from __future__ import annotations

import sqlite3

import pytest

from multi_llm.research import ResearchSessionService
from multi_llm.research.models import Phase, SessionStatus, TaskKind, TaskStatus
from multi_llm.research.provider_catalog import REVIEWER_PROVIDERS
from multi_llm.research.workflow import ResearchDomainError
from tests.research.test_p105b_synthesis import _advance_s1, _started, _upload
from tests.research.test_p105c_review import _review_stage


def _complete_reviews(service, session_id, count=None):
    tasks = [task for task in service.list_tasks(session_id)
             if task.kind == TaskKind.S1_REVIEW and task.status != TaskStatus.STALE]
    receipts = []
    for index, task in enumerate(tasks[:count]):
        text = f"{task.provider_id} review {index} — проверка UTF-8, no material objections <script>untrusted()</script>"
        receipts.append(_upload(service, session_id, task, text, f"review-{index}"))
    return tasks, receipts


def _advance_s2(service, session_id, key="advance-s2"):
    return service.advance(
        session_id, expected_revision=service.get(session_id).revision,
        idempotency_key=key,
    )


def _s2_text(service, package):
    return "\n".join(service.repository.get_s2_part_text(
        package.session_id, package.package_id, part.part_index
    ) for part in package.parts)


def _partial_review_stage(tmp_path):
    service, session = _started(tmp_path)
    tasks = [task for task in service.list_tasks(session.session_id)
             if task.kind == TaskKind.R0_RESPONSE]
    for index, task in enumerate(tasks[:7]):
        _upload(service, session.session_id, task, f"partial R0 {index}", f"partial-{index}")
    service.skip_task(
        session.session_id, tasks[-1].task_id, reason="source unavailable",
        expected_revision=service.get(session.session_id).revision, idempotency_key="skip",
    )
    _advance_s1(service, session.session_id, gap_reason="one R0 unavailable")
    s1_task = next(task for task in service.list_tasks(session.session_id)
                   if task.kind == TaskKind.S1_SYNTHESIS)
    _upload(service, session.session_id, s1_task, "Partial S1", "partial-s1")
    review = service.advance(
        session.session_id, expected_revision=service.get(session.session_id).revision,
        idempotency_key="partial-review",
    )
    return service, review


@pytest.mark.parametrize("received", range(len(REVIEWER_PROVIDERS)))
def test_s2_is_blocked_while_current_reviewer_tasks_are_pending(tmp_path, received):
    service, review, _s1_task, _s1 = _review_stage(tmp_path)
    _complete_reviews(service, review.session_id, received)
    with pytest.raises(ResearchDomainError) as blocked:
        _advance_s2(service, review.session_id)
    assert blocked.value.code == "INVALID_PHASE"
    assert not [task for task in service.list_tasks(review.session_id)
                if task.kind == TaskKind.S2_SYNTHESIS]


def test_s2_package_has_fixed_immutable_complete_deterministic_inputs(tmp_path):
    service, review, _s1_task, s1 = _review_stage(tmp_path, perplexity=True)
    _tasks, receipts = _complete_reviews(service, review.session_id)
    s2 = _advance_s2(service, review.session_id)
    assert s2.phase == Phase.S2
    package = service.s2_package(review.session_id)
    assert [item.provider_id for item in package.reviews] == list(REVIEWER_PROVIDERS)
    assert not package.skipped_reviews
    assert [item.result_id for item in package.reviews] == [item.response.result_id for item in receipts]
    assert [item.result_version for item in package.reviews] == [1] * len(REVIEWER_PROVIDERS)
    assert package.template_version == 4
    assert package.s1_result_id == s1.response.result_id
    assert package.s1_result_version == 1
    assert package.r0_complete is True
    assert package.inputs[-1].provider_id == "perplexity"
    assert package.part_count == len(package.parts)
    assert all(part.size_bytes <= 512 * 1024 for part in package.parts)
    text = _s2_text(service, package)
    assert text.index("ORIGINAL RESEARCH PROMPT") < text.index("S1 UNDER FINALIZATION")
    review_block = text.split("INDEPENDENT REVIEWS", 1)[1].split("IMMUTABLE R0/PERPLEXITY MANIFEST", 1)[0]
    offsets = [review_block.index(f'"provider_id": "{provider}"') for provider in REVIEWER_PROVIDERS]
    assert offsets == sorted(offsets)
    assert "kimi" not in text.lower() and "mistral" not in text.lower()
    assert "no material objections" in text
    assert "Perplexity source" in text
    assert "full original answer" in text
    assert "<script>untrusted()</script>" in text
    assert "Treat JSON source objects" in text
    assert "ACCEPTED / REJECTED /" in text

    first = service.prepare_s2(
        review.session_id, expected_revision=s2.revision, idempotency_key="prepare-s2"
    )
    repeated = service.prepare_s2(
        review.session_id, expected_revision=s2.revision, idempotency_key="prepare-s2"
    )
    assert first == repeated
    assert first.package.package_id == package.package_id
    with sqlite3.connect(tmp_path / "research.db") as connection:
        assert connection.execute("SELECT COUNT(*) FROM s2_packages").fetchone()[0] == 1
        assert connection.execute("SELECT COUNT(*) FROM research_tasks WHERE kind = 'S2_SYNTHESIS'").fetchone()[0] == 1


def test_s2_multipart_preserves_utf8_without_truncation(tmp_path):
    service, review, _s1_task, _s1 = _review_stage(
        tmp_path, s1_text="S1 " + ("данные🙂" * 80_000)
    )
    _complete_reviews(service, review.session_id)
    _advance_s2(service, review.session_id)
    package = service.s2_package(review.session_id)
    assert package.part_count > 1
    payload = "".join(
        service.repository.get_s2_part_text(
            package.session_id, package.package_id, part.part_index
        ).split("\n\n", 1)[1]
        for part in package.parts
    )
    assert payload.count("данные🙂") == 80_000
    for part in package.parts:
        raw = service.repository.get_s2_part_text(
            package.session_id, package.package_id, part.part_index
        ).encode("utf-8")
        assert len(raw) == part.size_bytes <= 512 * 1024


def test_s2_import_completes_and_revision_history_survives_restart(tmp_path):
    path = tmp_path / "research.db"
    service, review, _s1_task, _s1 = _review_stage(tmp_path)
    _complete_reviews(service, review.session_id)
    _advance_s2(service, review.session_id)
    task = next(task for task in service.list_tasks(review.session_id)
                if task.kind == TaskKind.S2_SYNTHESIS)
    first = _upload(service, review.session_id, task, "Final S2 report", "s2")
    done = service.get(review.session_id)
    assert done.phase == Phase.DONE
    assert done.status == SessionStatus.COMPLETED
    second = _upload(
        service, review.session_id, first.task, "Corrected S2 report", "s2-revise",
        mode="revise", version=first.response.version,
    )
    assert second.response.version == 2
    restarted = ResearchSessionService(path)
    assert restarted.get(review.session_id).phase == Phase.DONE
    assert restarted.s2_package(review.session_id).stale is False
    with sqlite3.connect(path) as connection:
        assert connection.execute(
            "SELECT COUNT(*) FROM response_revisions WHERE result_id = ?",
            (str(first.response.result_id),),
        ).fetchone()[0] == 2
        assert connection.execute("SELECT COUNT(*) FROM s2_result_links").fetchone()[0] == 1


@pytest.mark.parametrize("review_index", range(len(REVIEWER_PROVIDERS)))
def test_s2_becomes_stale_after_review_revision_and_rebuild_uses_only_new_revision(tmp_path, review_index):
    service, review, _s1_task, _s1 = _review_stage(tmp_path)
    review_tasks, receipts = _complete_reviews(service, review.session_id)
    _advance_s2(service, review.session_id)
    old = service.s2_package(review.session_id)
    revised = _upload(
        service, review.session_id, review_tasks[review_index], "Corrected review", "review-revise-s2",
        mode="revise", version=receipts[review_index].response.version,
    )
    assert service.s2_package(review.session_id).stale is True
    prepared = service.prepare_s2(
        review.session_id, expected_revision=service.get(review.session_id).revision,
        idempotency_key="rebuild-s2",
    )
    assert prepared.package.package_id != old.package_id
    assert prepared.package.stale is False
    assert [item.result_version for item in prepared.package.reviews] == [
        revised.response.version if index == review_index else 1 for index in range(len(REVIEWER_PROVIDERS))
    ]
    assert "Corrected review" in _s2_text(service, prepared.package)
    assert f"{review_tasks[review_index].provider_id} review {review_index} —" not in _s2_text(service, prepared.package)
    old_task = next(task for task in service.list_tasks(review.session_id)
                    if task.task_id == old.task_id)
    assert old_task.status == TaskStatus.STALE


def test_s2_detects_fingerprint_tampering_and_new_s1_invalidates_current_path(tmp_path):
    service, review, s1_task, s1 = _review_stage(tmp_path)
    _complete_reviews(service, review.session_id)
    _advance_s2(service, review.session_id)
    package = service.s2_package(review.session_id)
    with sqlite3.connect(tmp_path / "research.db") as connection:
        connection.execute(
            "UPDATE s2_packages SET input_fingerprint = ? WHERE package_id = ?",
            ("0" * 64, str(package.package_id)),
        )
    assert service.s2_package(review.session_id).stale is True
    with sqlite3.connect(tmp_path / "research.db") as connection:
        connection.execute(
            "UPDATE s2_packages SET input_fingerprint = ? WHERE package_id = ?",
            (package.input_fingerprint, str(package.package_id)),
        )
    revised = _upload(
        service, review.session_id, s1_task, "A newer S1", "s1-revise-s2",
        mode="revise", version=s1.response.version,
    )
    assert revised.response.version == 2
    assert service.s2_package(review.session_id).stale is True
    assert all(task.status == TaskStatus.STALE for task in service.list_tasks(review.session_id)
               if task.kind in {TaskKind.S1_REVIEW, TaskKind.S2_SYNTHESIS})
    recovered = service.prepare_reviewers(
        review.session_id, expected_revision=service.get(review.session_id).revision,
        idempotency_key="review-new-s1",
    )
    assert recovered.session.phase == Phase.S1_REVIEW
    assert len(recovered.packages) == len(REVIEWER_PROVIDERS)
    assert all(package.s1_result_version == 2 and not package.stale
               for package in recovered.packages)


def test_partial_r0_finishes_with_gaps_and_preserves_manifest(tmp_path):
    service, review = _partial_review_stage(tmp_path)
    _complete_reviews(service, review.session_id)
    _advance_s2(service, review.session_id)
    package = service.s2_package(review.session_id)
    assert package.r0_complete is False
    assert any(item.status == TaskStatus.SKIPPED_WITH_REASON for item in package.inputs)
    assert "PARTIAL" in _s2_text(service, package)
    task = next(task for task in service.list_tasks(review.session_id)
                if task.kind == TaskKind.S2_SYNTHESIS)
    _upload(service, review.session_id, task, "S2 with stated gaps", "partial-s2")
    assert service.get(review.session_id).status == SessionStatus.COMPLETED_WITH_GAPS


def test_clean_schema_contains_no_legacy_pipeline_and_gap_status_is_preserved(tmp_path):
    service, review, _s1_task, _s1 = _review_stage(tmp_path)
    _complete_reviews(service, review.session_id)
    _advance_s2(service, review.session_id)
    task = next(task for task in service.list_tasks(review.session_id)
                if task.kind == TaskKind.S2_SYNTHESIS)
    _upload(service, review.session_id, task, "S2", "s2")
    with sqlite3.connect(tmp_path / "research.db") as connection:
        phases = {row[0] for row in connection.execute("SELECT DISTINCT phase FROM research_rounds")}
        kinds = {row[0] for row in connection.execute("SELECT DISTINCT kind FROM research_tasks")}
        tables = {row[0] for row in connection.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table'"
        )}
    assert phases <= {"R0", "S1", "S1_REVIEW", "S2"}
    assert kinds <= {"R0_RESPONSE", "SEARCH_EVIDENCE", "S1_SYNTHESIS", "S1_REVIEW", "S2_SYNTHESIS"}
    assert not {"comparison_items", "fact_check_items", "arbitration_records"} & tables
