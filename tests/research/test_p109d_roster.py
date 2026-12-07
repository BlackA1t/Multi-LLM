import sqlite3

from multi_llm.research import ResearchSessionService, repository
from multi_llm.research.migration import ROSTER_SCHEMA
from multi_llm.research.models import Phase, SessionStatus, TaskKind
from multi_llm.research.provider_catalog import REVIEWER_PROVIDERS_V2
from tests.research.test_p105b_synthesis import _upload
from tests.research.test_p105c_review import _package_text, _review_stage
from tests.research.test_p105d_finalization import _advance_s2, _s2_text
from tests.research.test_p108_workflow import _skip


def test_schema_six_preserves_completed_partial_review_and_unfinished_roster(tmp_path, monkeypatch):
    database = tmp_path / "research.db"
    with monkeypatch.context() as previous_release:
        previous_release.setattr(repository, "CURRENT_REVIEWER_ROSTER", 2)
        service, session, _, _ = _review_stage(tmp_path, perplexity=True)
        unfinished = service.create(question="Synthetic unfinished investigation", idempotency_key="unfinished")
    session_id = session.session_id
    tasks = [task for task in service.list_tasks(session_id) if task.kind == TaskKind.S1_REVIEW]
    assert tuple(task.provider_id for task in tasks) == REVIEWER_PROVIDERS_V2
    for task in tasks:
        if task.provider_id in ("zai", "claude"):
            _upload(service, session_id, task, f"Synthetic review {task.provider_id}", f"archive-{task.provider_id}")
        else:
            _skip(service, task)
    _advance_s2(service, session_id)
    s2 = service.s2_package(session_id)
    task = next(task for task in service.list_tasks(session_id) if task.task_id == s2.task_id)
    _upload(service, session_id, task, "Synthetic conclusion", "archive-final")
    completed = service.get(session_id)
    assert completed.phase == Phase.DONE and completed.status == SessionStatus.COMPLETED_WITH_GAPS
    assert [item.provider_id for item in s2.skipped_reviews] == ["kimi", "mistral"]
    s2_text = _s2_text(service, s2)
    assert "Review completeness: PARTIAL 2/4" in s2_text
    reviews = service.reviewer_packages(session_id)
    review_texts = [_package_text(service, package) for package in reviews]
    tasks = service.list_tasks(session_id)
    responses = service.list_responses(session_id)

    # Present the populated fixture with the exact roster table constraint shipped in v6.
    with sqlite3.connect(database) as db:
        db.executescript(
            "BEGIN; ALTER TABLE research_reviewer_rosters RENAME TO fixture_rosters; "
            + ROSTER_SCHEMA
            + "INSERT INTO research_reviewer_rosters SELECT * FROM fixture_rosters; "
            "DROP TABLE fixture_rosters; UPDATE schema_identity SET version = 6;"
        )

    restarted = ResearchSessionService(database)
    new = restarted.create(question="Synthetic v3 investigation", idempotency_key="new")
    assert restarted.get(session_id) == completed
    assert restarted.get(unfinished.session_id) == unfinished
    assert restarted.list_tasks(session_id) == tasks
    assert restarted.list_responses(session_id) == responses
    assert restarted.reviewer_packages(session_id) == reviews
    assert [_package_text(restarted, package) for package in reviews] == review_texts
    assert restarted.s2_package(session_id) == s2
    assert _s2_text(restarted, s2) == s2_text
    with sqlite3.connect(database) as db:
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
        assert db.execute("PRAGMA integrity_check").fetchone() == ("ok",)
        assert db.execute("SELECT version FROM schema_identity").fetchone() == (7,)
        assert dict(db.execute("SELECT session_id, roster_version FROM research_reviewer_rosters")) == {
            str(session_id): 2, str(unfinished.session_id): 2, str(new.session_id): 3,
        }
