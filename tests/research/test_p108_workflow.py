import sqlite3
from uuid import uuid4

import pytest

from multi_llm.research import ResearchSessionService
from multi_llm.research.migration import BASE_SCHEMA, CANCELLATION_SCHEMA, SKIP_SCHEMA
from multi_llm.research.models import Phase, SessionStatus, TaskKind, TaskStatus
from multi_llm.research.provider_catalog import REVIEWER_PROVIDERS
from multi_llm.research.workflow import ResearchDomainError
from tests.research.test_p105b_synthesis import _advance_s1, _started, _upload
from tests.research.test_p105c_review import _review_stage
from tests.research.test_p105d_finalization import _advance_s2, _complete_reviews, _s2_text


def _skip(service, task):
    return service.skip_task(
        task.session_id, task.task_id, reason="Пропущено пользователем",
        expected_revision=service.get(task.session_id).revision, idempotency_key=str(uuid4()),
    )


def test_skip_every_r0_and_search_reject_empty_then_restore_and_reopen(tmp_path):
    service, session = _started(tmp_path, perplexity_prompt="Synthetic search")
    tasks = service.list_tasks(session.session_id)
    for task in tasks:
        assert _skip(service, task).status == TaskStatus.SKIPPED_WITH_REASON
    with pytest.raises(ResearchDomainError, match="at least one"):
        _advance_s1(service, session.session_id)
    service = ResearchSessionService(tmp_path / "research.db")
    assert len(service.list_tasks(session.session_id)) == 9
    assert not service.list_responses(session.session_id)
    chosen = tasks[0]
    restored = service.restore_task(
        session.session_id, chosen.task_id, expected_revision=service.get(session.session_id).revision,
        idempotency_key="restore",
    )
    assert restored.status == TaskStatus.PROMPT_READY
    _upload(service, session.session_id, restored, "One valid source", "one-source")
    assert _advance_s1(service, session.session_id).phase == Phase.S1
    package = service.s1_package(session.session_id)
    assert not package.r0_complete
    assert sum(item.status == TaskStatus.SKIPPED_WITH_REASON for item in package.inputs) == 8
    assert all(item.sha256 is None for item in package.inputs if item.status == TaskStatus.SKIPPED_WITH_REASON)
    recovered = next(item for item in service.list_tasks(session.session_id) if item.task_id == chosen.task_id)
    assert recovered.skip_history[0].manual
    assert recovered.skip_history[0].reason == "Пропущено пользователем"
    s1 = next(item for item in service.list_tasks(session.session_id) if item.kind == TaskKind.S1_SYNTHESIS)
    with pytest.raises(ResearchDomainError):
        _skip(service, s1)


@pytest.mark.parametrize("received", range(len(REVIEWER_PROVIDERS)))
def test_s2_partial_reviews_manifest_and_completion(tmp_path, received):
    service, session, _, _ = _review_stage(tmp_path)
    tasks, _ = _complete_reviews(service, session.session_id, received)
    for task in tasks[received:]:
        _skip(service, task)
    if not received:
        with pytest.raises(ResearchDomainError, match="at least one"):
            _advance_s2(service, session.session_id)
        return
    advanced = _advance_s2(service, session.session_id)
    assert advanced.phase == Phase.S2
    service = ResearchSessionService(tmp_path / "research.db")
    package = service.s2_package(session.session_id)
    assert not package.stale
    assert len(package.reviews) == received
    assert [row.task_id for row in package.skipped_reviews] == [task.task_id for task in tasks[received:]]
    assert f"Review completeness: PARTIAL {received}/{len(REVIEWER_PROVIDERS)}" in _s2_text(service, package)
    task = next(item for item in service.list_tasks(session.session_id) if item.task_id == package.task_id)
    with pytest.raises(ResearchDomainError):
        _skip(service, task)
    _upload(service, session.session_id, task, "Synthetic final report", "final", source="clipboard_manual")
    assert service.get(session.session_id).status == SessionStatus.COMPLETED_WITH_GAPS


def test_clipboard_rejects_task_prompt_cross_provider_copy_and_same_revision(tmp_path):
    service, session = _started(tmp_path)
    first, second, *_ = service.list_tasks(session.session_id)
    prompt = service.repository.get_prompt_text(session.session_id, first.task_id)
    with pytest.raises(ResearchDomainError) as copied:
        _upload(service, session.session_id, first, prompt, "prompt", source="clipboard_manual")
    assert copied.value.code == "CLIPBOARD_PROMPT"
    assert not service.list_responses(session.session_id)
    text = "  ## Синтетический ответ 🚀\n\n**текст**  "
    initial = _upload(service, session.session_id, first, text, "first", source="clipboard_manual")
    assert initial.response.source_type == "clipboard_manual"
    with pytest.raises(ResearchDomainError) as cross_provider:
        _upload(service, session.session_id, second, text, "second", source="clipboard_manual")
    assert cross_provider.value.code == "DUPLICATE_RESPONSE"
    with pytest.raises(ResearchDomainError) as duplicate:
        _upload(service, session.session_id, first, text, "duplicate",
                mode="revise", version=1, source="clipboard_manual")
    assert duplicate.value.code == "DUPLICATE_RESPONSE"
    revision = _upload(service, session.session_id, first, text + "v2", "revision",
                       mode="revise", version=1, source="clipboard_manual")
    assert revision.response.version == 2
    original, _ = service.response_chunk(session.session_id, initial.response.result_id, version=1, offset=0, limit=1024)
    assert original.decode() == text


@pytest.mark.parametrize("old_version", [1, 2, 3])
def test_additive_schema_migration_preserves_existing_session(tmp_path, old_version):
    path = tmp_path / "research.db"
    with sqlite3.connect(path) as connection:
        connection.executescript(BASE_SCHEMA)
        if old_version >= 2:
            connection.executescript(SKIP_SCHEMA)
        if old_version == 3:
            connection.executescript(CANCELLATION_SCHEMA)
        connection.execute("UPDATE schema_identity SET version = ?", (old_version,))
        connection.execute(
            """INSERT INTO research_sessions
               (session_id, question, phase, status, create_idempotency_key, created_at, updated_at)
               VALUES (?, 'Synthetic before migration', 'DRAFT', 'ACTIVE', 'existing', ?, ?)""",
            ("123e4567-e89b-42d3-a456-426614174000", "2026-11-14T00:00:00Z", "2026-11-14T00:00:00Z"),
        )
    service = ResearchSessionService(path)
    assert service.list()[0].phase == Phase.DRAFT
    assert service.get("123e4567-e89b-42d3-a456-426614174000").question == "Synthetic before migration"
    with sqlite3.connect(path) as connection:
        assert connection.execute("PRAGMA integrity_check").fetchone() == ("ok",)
        assert connection.execute("SELECT version FROM schema_identity").fetchone() == (7,)


def test_previous_manual_response_and_unavailable_task_are_readable(tmp_path):
    service, session = _started(tmp_path)
    received, unavailable, *_ = service.list_tasks(session.session_id)
    original = "Previously stored text 🚀"
    receipt = _upload(service, session.session_id, received, original, "legacy-response")
    with sqlite3.connect(tmp_path / "research.db") as connection:
        connection.execute(
            "UPDATE research_tasks SET status = 'UNAVAILABLE', gap_reason = ? WHERE task_id = ?",
            ("Previous availability event", str(unavailable.task_id)),
        )
    service = ResearchSessionService(tmp_path / "research.db")
    saved = service.list_responses(session.session_id)[0]
    assert saved == receipt.response
    content, _ = service.response_chunk(session.session_id, saved.result_id, version=1, offset=0, limit=1024)
    assert content.decode("utf-8") == original
    historical = next(item for item in service.list_tasks(session.session_id) if item.task_id == unavailable.task_id)
    assert historical.status == TaskStatus.UNAVAILABLE
    assert historical.gap_reason == "Previous availability event"
    assert _skip(service, historical).status == TaskStatus.SKIPPED_WITH_REASON
