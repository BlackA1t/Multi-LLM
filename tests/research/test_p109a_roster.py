import sqlite3
from uuid import uuid4
import pytest

from multi_llm.research import ResearchSessionService
from multi_llm.research.migration import BASE_SCHEMA, CANCELLATION_SCHEMA, ROSTER_SCHEMA, SKIP_SCHEMA
from multi_llm.research.models import Phase, SessionStatus, TaskKind
from multi_llm.research.provider_catalog import LEGACY_REVIEWER_PROVIDERS, REVIEWER_PROVIDERS
from tests.research.test_p105b_synthesis import _advance_s1, _complete_r0, _upload
from tests.research.test_p105c_review import _package_text
from tests.research.test_p105d_finalization import _advance_s2, _complete_reviews, _s2_text


@pytest.mark.parametrize("old_schema,roster", [(3, LEGACY_REVIEWER_PROVIDERS), (4, REVIEWER_PROVIDERS)])
def test_legacy_draft_keeps_roster_and_completed_artifacts_survive_restart(tmp_path, old_schema, roster):
    database = tmp_path / "synthetic.db"
    session_id = str(uuid4())
    with sqlite3.connect(database) as connection:
        connection.executescript(BASE_SCHEMA + SKIP_SCHEMA + CANCELLATION_SCHEMA)
        if old_schema == 4:
            connection.executescript(ROSTER_SCHEMA)
        connection.execute("UPDATE schema_identity SET version = ?", (old_schema,))
        connection.execute(
            """INSERT INTO research_sessions
               (session_id, question, phase, status, create_idempotency_key, created_at, updated_at)
               VALUES (?, 'Synthetic legacy prompt', 'DRAFT', 'ACTIVE', 'legacy', ?, ?)""",
            (session_id, "2026-11-14T00:00:00Z", "2026-11-14T00:00:00Z"),
        )
        if old_schema == 4:
            connection.execute("INSERT INTO research_reviewer_rosters VALUES (?, 2)", (session_id,))

    service = ResearchSessionService(database)
    assert str(service.create(question="Synthetic legacy prompt", idempotency_key="legacy").session_id) == session_id
    service.start(session_id, expected_revision=0, idempotency_key="legacy-start")
    _complete_r0(service, session_id)
    _advance_s1(service, session_id)
    assert service.s1_package(session_id).template_version == 1
    s1 = next(task for task in service.list_tasks(session_id) if task.kind == TaskKind.S1_SYNTHESIS)
    receipt = _upload(service, session_id, s1, "Synthetic legacy S1", "legacy-s1")
    service.advance(session_id, expected_revision=receipt.session_revision, idempotency_key="legacy-review")
    # Reopen an unfinished legacy review round before processing its submissions.
    service = ResearchSessionService(database)
    old_reviews = service.reviewer_packages(session_id)
    assert tuple(package.provider_id for package in old_reviews) == roster
    assert {package.template_version for package in old_reviews} == {1}
    old_bytes = [_package_text(service, package) for package in old_reviews]
    _complete_reviews(service, session_id)
    _advance_s2(service, session_id)
    old_s2 = service.s2_package(session_id)
    assert old_s2.template_version == old_schema - 2
    assert tuple(review.provider_id for review in old_s2.reviews) == roster
    old_text = _s2_text(service, old_s2)
    assert "FIXED ORDER " + ", ".join(provider.upper() for provider in roster) in old_text
    s2 = next(task for task in service.list_tasks(session_id) if task.task_id == old_s2.task_id)
    _upload(service, session_id, s2, "Synthetic legacy conclusion", "legacy-s2")

    new = service.create(question="Synthetic new prompt", idempotency_key="new")
    assert new.phase == Phase.DRAFT
    service = ResearchSessionService(database)
    assert service.get(session_id).status == SessionStatus.COMPLETED
    assert service.reviewer_packages(session_id) == old_reviews
    assert [_package_text(service, package) for package in old_reviews] == old_bytes
    assert service.s2_package(session_id) == old_s2
    assert _s2_text(service, old_s2) == old_text
    with sqlite3.connect(database) as connection:
        assert dict(connection.execute("SELECT session_id, roster_version FROM research_reviewer_rosters")) == {
            session_id: old_schema - 2, str(new.session_id): 2,
        }
    assert len(REVIEWER_PROVIDERS) == 4
