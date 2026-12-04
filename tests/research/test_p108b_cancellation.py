from concurrent.futures import ThreadPoolExecutor

import pytest

from multi_llm.research import ResearchSessionService
from multi_llm.research.models import Phase, SessionStatus, TaskKind, TaskStatus
from multi_llm.research.provider_catalog import REVIEWER_PROVIDERS
from multi_llm.research.workflow import ResearchDomainError, StaleRevisionError
from tests.research.test_p105b_synthesis import _advance_s1, _started, _upload
from tests.research.test_p105c_review import _review_stage
from tests.research.test_p105d_finalization import _advance_s2, _complete_reviews
from tests.research.test_p108_workflow import _skip


def _cancel(service, response, revision, key):
    return service.cancel_response(
        response.task.session_id, response.task.task_id, expected_revision=revision,
        expected_result_version=response.response.version, idempotency_key=key,
    )


def test_cancel_is_atomic_concurrent_replayable_and_persistent(tmp_path):
    service, session = _started(tmp_path, perplexity_prompt="Synthetic search")
    task, *other, search = service.list_tasks(session.session_id)
    original = _upload(service, session.session_id, task, "Original synthetic answer 🚀", "initial")
    revision = original.session_revision
    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = {key: pool.submit(_cancel, service, original, revision, key) for key in ("first", "second")}
        successes = []
        for key, future in futures.items():
            try:
                successes.append((key, future.result()))
            except StaleRevisionError:
                pass
    assert len(successes) == 1
    key, receipt = successes[0]
    service = ResearchSessionService(tmp_path / "research.db")
    assert not service.list_responses(session.session_id)
    restored = service.list_tasks(session.session_id)[0]
    assert restored.status == TaskStatus.PROMPT_READY
    assert restored.cancelled_responses[0].response == original.response
    content, _ = service.response_chunk(session.session_id, original.response.result_id, version=1, offset=0, limit=1024)
    assert content.decode("utf-8") == "Original synthetic answer 🚀"
    new = _upload(service, session.session_id, restored, "Replacement synthetic answer", "new", source="clipboard_manual")
    assert new.response.version == 2 and new.response.result_id == original.response.result_id
    assert _cancel(service, original, revision, key) == receipt
    assert service.list_responses(session.session_id) == [new.response]
    with pytest.raises(StaleRevisionError):
        _cancel(service, original, new.session_revision, "wrong-version")
    for pending in other:
        _skip(service, pending)
    assert search.kind == TaskKind.SEARCH_EVIDENCE
    search_response = _upload(service, session.session_id, search, "Cancelled search material", "search")
    _cancel(service, search_response, search_response.session_revision, "cancel-search")
    _advance_s1(service, session.session_id)
    inputs = service.s1_package(session.session_id).inputs
    assert inputs[0].result_version == 2
    assert inputs[-1].provider_id == "perplexity" and inputs[-1].sha256 is None
    assert len([e for e in service.repository.list_events(session.session_id) if e.event_type == "response.cancelled"]) == 2


def test_cancel_s1_invalidates_reviews_and_allows_a_fresh_synthesis(tmp_path):
    service, session, s1_task, first = _review_stage(tmp_path)
    _complete_reviews(service, session.session_id)
    reverted = _cancel(service, first, service.get(session.session_id).revision, "cancel-s1")
    assert reverted.phase == Phase.S1
    assert all(package.stale for package in service.reviewer_packages(session.session_id))
    assert all(task.status == TaskStatus.STALE for task in service.list_tasks(session.session_id)
               if task.kind == TaskKind.S1_REVIEW)
    fresh = _upload(service, session.session_id, s1_task, "Replacement synthesis", "replacement-s1")
    assert fresh.response.version == 2
    service.advance(session.session_id, expected_revision=fresh.session_revision, idempotency_key="new-review")
    packages = service.reviewer_packages(session.session_id)
    assert len([package for package in packages if not package.stale and package.s1_result_version == 2]) == len(REVIEWER_PROVIDERS)


def test_cancel_review_invalidates_prepared_s2_and_keeps_other_reviews(tmp_path):
    service, session, _, _ = _review_stage(tmp_path)
    tasks, reviews = _complete_reviews(service, session.session_id)
    finalizing = _advance_s2(service, session.session_id)
    old_package = service.s2_package(session.session_id)
    reverted = _cancel(service, reviews[0], finalizing.revision, "cancel-review")
    assert reverted.phase == Phase.S1_REVIEW
    assert service.s2_package(session.session_id).stale
    with pytest.raises(ResearchDomainError):
        _advance_s2(service, session.session_id, key="blocked")
    _skip(service, tasks[0])
    _advance_s2(service, session.session_id, key="prepared-with-skip")
    package = service.s2_package(session.session_id)
    assert not package.stale and package.package_id != old_package.package_id
    assert [r.result_id for r in package.reviews] == [r.response.result_id for r in reviews[1:]]
    assert [r.task_id for r in package.skipped_reviews] == [tasks[0].task_id]
    s2_task = next(task for task in service.list_tasks(session.session_id) if task.task_id == package.task_id)
    result = _upload(service, session.session_id, s2_task, "Final synthetic report", "s2")
    assert service.get(session.session_id).status == SessionStatus.COMPLETED_WITH_GAPS
    with pytest.raises(ResearchDomainError, match="active session"):
        _cancel(service, result, result.session_revision, "terminal")
    assert service.get(session.session_id).phase == Phase.DONE
