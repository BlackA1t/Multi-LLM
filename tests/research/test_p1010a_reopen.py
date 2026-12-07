import pytest

from multi_llm.research.models import Phase, TaskKind, TaskStatus
from multi_llm.research.workflow import ResearchDomainError
from tests.research.test_p105b_synthesis import _advance_s1, _started, _upload
from tests.research.test_p105c_review import _review_stage
from tests.research.test_p105d_finalization import _advance_s2, _complete_reviews
from tests.research.test_p108_workflow import _skip


@pytest.mark.parametrize("restore", [False, True])
def test_reopen_r0_after_s1_preparation_retains_old_package(tmp_path, restore):
    service, session = _started(tmp_path)
    session_id = session.session_id
    tasks = service.list_tasks(session_id)
    for index, task in enumerate(tasks[:-1]):
        _upload(service, session_id, task, f"Synthetic R0 {index}", f"r0-{index}")
    last = tasks[-1]
    original = _skip(service, last) if restore else _upload(service, session_id, last, "Original response", "original")
    first_s1 = _advance_s1(service, session_id)
    old_package = service.s1_package(session_id)
    old_text = service.repository.get_s1_part_text(session_id, old_package.package_id, 0)
    arguments = dict(expected_revision=first_s1.revision, idempotency_key="reopen")
    if restore:
        service.restore_task(session_id, last.task_id, **arguments)
    else:
        service.cancel_response(session_id, last.task_id, expected_result_version=original.response.version, **arguments)
    assert service.get(session_id).phase == Phase.R0
    assert service.get(session_id).gap_reason is None
    assert service.s1_package(session_id).stale
    assert next(item for item in service.list_tasks(session_id) if item.task_id == old_package.task_id).status == TaskStatus.STALE
    with pytest.raises(ResearchDomainError):
        _advance_s1(service, session_id, key="blocked")
    receipt = _upload(service, session_id, last, "Replacement response", "replacement")
    assert receipt.response.version == (1 if restore else 2)
    second_s1 = _advance_s1(service, session_id, key="advance-again")
    assert second_s1.phase == Phase.S1 and second_s1.gap_reason is None
    assert service.s1_package(session_id).package_id != old_package.package_id
    assert service.repository.get_s1_part_text(session_id, old_package.package_id, 0) == old_text


def test_restore_prior_review_after_partial_advance_to_s2(tmp_path):
    service, session, _, _ = _review_stage(tmp_path)
    session_id = session.session_id
    tasks, _ = _complete_reviews(service, session_id, 1)
    skipped = _skip(service, tasks[-1])
    first_s2 = _advance_s2(service, session_id)
    original = service.s2_package(session_id)
    service.restore_task(session_id, skipped.task_id, expected_revision=first_s2.revision, idempotency_key="restore")
    assert service.get(session_id).phase == Phase.S1_REVIEW
    assert service.s2_package(session_id).stale
    assert service.list_tasks(session_id)[-1].kind == TaskKind.S2_SYNTHESIS
    _upload(service, session_id, skipped, "Restored review", "restored-review")
    second_s2 = _advance_s2(service, session_id, key="advance-again")
    assert second_s2.phase == Phase.S2 and second_s2.gap_reason is None
    assert service.s2_package(session_id).package_id != original.package_id
    assert len(service.s2_package(session_id).reviews) == 2
