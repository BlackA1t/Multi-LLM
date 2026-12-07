from concurrent.futures import ThreadPoolExecutor
import hashlib
import sqlite3
from threading import Barrier

import pytest

from multi_llm.research import ResearchSessionService
from multi_llm.research.models import TaskKind
from multi_llm.research.workflow import ResearchDomainError
from tests.research.test_p105b_synthesis import _advance_s1, _complete_r0, _package_texts, _started, _upload
from tests.research.test_p105c_review import _review_stage
from tests.research.test_p105d_finalization import _advance_s2, _complete_reviews


def _assert_rejected(service, session_id, task, text, error_code):
    session = service.get(session_id)
    responses = service.list_responses(session_id)
    with pytest.raises(ResearchDomainError) as rejected:
        _upload(service, session_id, task, text, "rejected", source="clipboard_manual")
    assert rejected.value.code == error_code
    assert service.get(session_id) == session
    assert service.list_responses(session_id) == responses
    return str(rejected.value)


@pytest.mark.parametrize("source", ["r0", "perplexity"])
def test_rejects_original_prompt_even_on_another_card_and_retries(tmp_path, source):
    service, session = _started(tmp_path, perplexity_prompt="Synthetic search\nstep two")
    session_id = session.session_id
    target = service.list_tasks(session_id)[1]
    original = session.question if source == "r0" else session.perplexity_prompt
    assert original is not None
    copied = " \t" + original.replace("\n", "\r\n") + "\r\n"
    message = _assert_rejected(service, session_id, target, copied, "CLIPBOARD_PROMPT")
    assert message == "Импорт отклонён: в буфере обмена находится исследовательский промпт, а не ответ нейросети"
    answer = f"  > {original}\n\n**Вывод** 🚀\r\n"
    receipt = _upload(service, session_id, target, answer, "corrected", source="clipboard_manual")
    stored, _ = service.response_chunk(session_id, receipt.response.result_id, version=1, offset=0, limit=1024)
    assert stored == answer.encode()
    assert receipt.response.sha256 == hashlib.sha256(stored).hexdigest()


@pytest.mark.parametrize("stage", ["S1", "S1_REVIEW", "S2"])
def test_rejects_full_logical_package(tmp_path, stage):
    service, session, _, _ = _review_stage(tmp_path)
    session_id = session.session_id
    if stage == "S1":
        package = service.s1_package(session_id)
        parts = _package_texts(service, package)
    elif stage == "S1_REVIEW":
        package = service.reviewer_packages(session_id)[0]
        parts = [service.repository.get_reviewer_part_text(session_id, package.package_id, part.part_index) for part in package.parts]
    else:
        _complete_reviews(service, session_id)
        _advance_s2(service, session_id)
        package = service.s2_package(session_id)
        parts = [service.repository.get_s2_part_text(session_id, package.package_id, part.part_index) for part in package.parts]
    active = service.get(session_id)
    target = next(task for task in service.list_tasks(session_id) if task.phase == active.phase)
    logical_body = "".join(part.split("\n\n", 1)[1] for part in parts)
    assert hashlib.sha256(logical_body.encode()).hexdigest() == package.package_sha256
    _assert_rejected(service, session_id, target, logical_body.replace("\n", "\r"), "CLIPBOARD_PROMPT")


def test_rejects_historical_multipart_prompt_and_keeps_bytes(tmp_path):
    service, session = _started(tmp_path)
    session_id = session.session_id
    tasks, receipts = _complete_r0(service, session_id)
    first = tasks[0]
    large = "Исторический материал 🧪\n" * 25_000
    _upload(service, session_id, first, large, "long-source", mode="revise", version=receipts[0].response.version)
    phase = _advance_s1(service, session_id)
    previous = service.s1_package(session_id)
    old_parts = _package_texts(service, previous)
    assert len(old_parts) > 1
    service.cancel_response(session_id, first.task_id, expected_revision=phase.revision,
                            expected_result_version=2, idempotency_key="cancel-source")
    _upload(service, session_id, first, "Replacement output", "replacement")
    _advance_s1(service, session_id, key="new-s1")
    current = service.s1_package(session_id)
    target = next(task for task in service.list_tasks(session_id) if task.task_id == current.task_id)
    _assert_rejected(service, session_id, target, old_parts[-1], "CLIPBOARD_PROMPT")
    # The first rejected upload remains subject to ordinary staging cleanup.
    with sqlite3.connect(tmp_path / "research.db") as db:
        pending = db.execute("SELECT upload_id FROM response_uploads WHERE idempotency_key = 'rejected'").fetchone()
    assert service.abort_upload(pending[0])
    _assert_rejected(service, session_id, target, "\n".join(old_parts), "CLIPBOARD_PROMPT")
    assert _package_texts(service, previous) == old_parts


@pytest.mark.parametrize("history", ["current", "revised", "cancelled"])
def test_other_provider_matches_history_without_exposing_text(tmp_path, history):
    service, session = _started(tmp_path)
    session_id = session.session_id
    first, second, *_ = service.list_tasks(session_id)
    original = "Synthetic private text\r\n**line**"
    prior = _upload(service, session_id, first, original, "original")
    if history == "revised":
        _upload(service, session_id, first, "Revision two", "revised", mode="revise", version=1)
    if history == "cancelled":
        service.cancel_response(session_id, first.task_id, expected_revision=prior.session_revision,
                                expected_result_version=1, idempotency_key="cancel")
    message = _assert_rejected(service, session_id, second, "\t" + original.replace("\r\n", "\n") + " ", "DUPLICATE_RESPONSE")
    assert message == "Импорт отклонён: этот ответ уже был сохранён в задании ChatGPT, стадия Независимые ответы R0"
    assert "Synthetic private text" not in message
    _upload(service, session_id, second, original.replace("**line**", "**Line**"), "independent")
    saved, _ = service.response_chunk(session_id, prior.response.result_id, version=1, offset=0, limit=1024)
    assert saved.decode() == original


def test_same_provider_across_stages_and_other_session_are_outside_duplicate_scope(tmp_path):
    service, session = _started(tmp_path)
    session_id = session.session_id
    _, receipts = _complete_r0(service, session_id)
    s1_phase = _advance_s1(service, session_id)
    s1 = next(task for task in service.list_tasks(session_id) if task.kind == TaskKind.S1_SYNTHESIS)
    original, _ = service.response_chunk(session_id, receipts[0].response.result_id, version=1, offset=0, limit=1024)
    same = _upload(service, session_id, s1, original.decode(), "same-provider", source="clipboard_manual")
    assert same.session_revision == s1_phase.revision + 1
    other = service.create(question="Separate question", idempotency_key="other")
    service.start(other.session_id, expected_revision=0, idempotency_key="other-start")
    target = service.list_tasks(other.session_id)[1]
    _upload(service, other.session_id, target, original.decode(), "separate", source="clipboard_manual")


def test_historical_cross_provider_duplicates_are_readable_without_rewrite(tmp_path):
    service, session = _started(tmp_path)
    session_id = session.session_id
    first, second, third, *_ = service.list_tasks(session_id)
    text = "Синтетическое совпадение"
    original = _upload(service, session_id, first, text, "first")
    other = _upload(service, session_id, second, "Legacy fixture placeholder", "second")
    # Pre-guard rows may contain duplicate content across different providers.
    database = tmp_path / "research.db"
    with sqlite3.connect(database) as db:
        db.execute(
            "UPDATE response_revisions SET response_text = ?, size_bytes = ?, sha256 = ? WHERE result_id = ?",
            (text, original.response.size_bytes, original.response.sha256, str(other.response.result_id)),
        )
        revisions = db.execute("SELECT * FROM response_revisions ORDER BY revision_id").fetchall()
    restarted = ResearchSessionService(database)
    _assert_rejected(restarted, session_id, third, text, "DUPLICATE_RESPONSE")
    assert len(restarted.list_responses(session_id)) == 2
    with sqlite3.connect(database) as db:
        assert db.execute("SELECT * FROM response_revisions ORDER BY revision_id").fetchall() == revisions


def test_concurrent_identical_imports_have_one_commit_and_no_durable_rejection(tmp_path):
    service, session = _started(tmp_path)
    session_id = session.session_id
    tasks = service.list_tasks(session_id)[:2]
    text = "Да".encode()
    digest = hashlib.sha256(text).hexdigest()
    barrier = Barrier(2, timeout=5)

    def attempt(task):
        worker = ResearchSessionService(tmp_path / "research.db")
        key = str(task.task_id)
        upload = worker.begin_upload(session_id, task.task_id, mode="create", size_bytes=len(text), sha256=digest,
                                     expected_revision=session.revision, expected_result_version=None,
                                     idempotency_key=key)
        worker.put_upload_part(upload.upload_id, part_index=0, chunk=text, sha256=digest)
        barrier.wait()
        try:
            worker.commit_upload(upload.upload_id, session_id=session_id, task_id=task.task_id,
                                 expected_revision=session.revision, idempotency_key=key,
                                 source_type="clipboard_manual", reported_model=None)
            return "OK"
        except ResearchDomainError as rejected:
            assert worker.abort_upload(upload.upload_id)
            return rejected.code

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(attempt, tasks)) == ["OK", "STALE_REVISION"]
    stored, = service.list_responses(session_id)
    other = next(task for task in tasks if task.task_id != stored.task_id)
    _assert_rejected(service, session_id, other, text.decode(), "DUPLICATE_RESPONSE")
    with sqlite3.connect(tmp_path / "research.db") as db:
        pending = db.execute("SELECT upload_id FROM response_uploads").fetchall()
        assert len(pending) == 1
        for table in ("research_results", "response_revisions", "operation_receipts"):
            assert db.execute(f"SELECT COUNT(*) FROM {table}").fetchone() == (1,)
    assert service.abort_upload(pending[0][0])
    with sqlite3.connect(tmp_path / "research.db") as db:
        assert db.execute("SELECT COUNT(*) FROM response_upload_parts").fetchone() == (0,)
