from contextlib import contextmanager, nullcontext
import json
import os
from pathlib import Path
from queue import Queue
import subprocess
import sys
from threading import Event, Thread
import time
from uuid import uuid4

import pytest

from multi_llm.research.clipboard_capture import CAPTURE_OPS, ClipboardCapture, Context, synthetic_enabled
from multi_llm.research.clipboard_listener import ClipboardIdentity, Win32Clipboard
from multi_llm.research.clipboard_port import TabContext
from multi_llm.research.native_host import _binary_stdio, run
from multi_llm.research.native_protocol import encode_message, read_message, write_message
from multi_llm.research.provider_catalog import CLIPBOARD_ORIGINS
from multi_llm.research.response_envelope import parse_response
from multi_llm.research.service import ResearchSessionService
from multi_llm.research.workflow import ResearchDomainError

ORIGIN = "chrome-extension://" + "a" * 32 + "/"
PRIVATE_TEST_TEXT = "R6_SYNTHETIC_REJECTED_CANARY"


def wrapped(scope, provider, body, separator="\n"):
    return f"MLLM/1 RESPONSE BEGIN {scope} {provider}{separator}{body}{separator}MLLM/1 RESPONSE END {scope} {provider}"


def started(path, *, perplexity=None):
    service = ResearchSessionService(path)
    session = service.create(question="Synthetic research prompt", perplexity_prompt=perplexity, idempotency_key="new")
    session = service.start(session.session_id, expected_revision=session.revision, idempotency_key="start")
    return service, session, {task.provider_id: task for task in service.list_tasks(session.session_id)}


@pytest.mark.parametrize("separator", ["\n", "\r\n", " "])
def test_envelope_preserves_body_and_rejects_bad_boundaries(separator):
    scope = "a" * 64
    valid = wrapped(scope, "unknown", "independent synthetic answer", separator)
    assert parse_response(valid).body == "independent synthetic answer"
    assert parse_response(valid.replace("END", "BEGIN")) is None
    assert parse_response(valid + "\nextra") is None
    assert parse_response(valid.replace("END " + scope, "END " + "b" * 64)) is None


def test_transaction_provenance_duplicate_and_revocation(tmp_path):
    service, session, tasks = started(tmp_path / "synthetic.db")
    repo = service.repository
    key = session.session_id
    first, second = tasks["alice"], tasks["deepseek"]
    _, scope = repo.clipboard_target(key, first.task_id, session.revision)
    assert repo.clipboard_prompt(key, session.revision, task_id=first.task_id) == repo.clipboard_prompt(
        key, session.revision, task_id=second.task_id)
    original = repo.get_prompt_text(key, first.task_id)
    with pytest.raises(ResearchDomainError, match="исследовательский промпт"):
        repo.commit_clipboard_auto(key, first.task_id, session.revision, wrapped(scope, "unknown", original),
                                   commit_guard=nullcontext)

    @contextmanager
    def revoked():
        raise ResearchDomainError("CAPTURE_REVOKED", "Test revocation at commit")
        yield

    answer = wrapped(scope, "unknown", "Synthetic alpha")
    with pytest.raises(ResearchDomainError, match="Test revocation"):
        repo.commit_clipboard_auto(key, first.task_id, session.revision, answer, commit_guard=revoked)
    assert not service.list_responses(key)
    receipt = repo.commit_clipboard_auto(key, first.task_id, session.revision, answer, commit_guard=nullcontext)
    assert receipt.response.source_type == "clipboard_auto"
    assert repo.commit_clipboard_auto(key, first.task_id, session.revision, answer, commit_guard=nullcontext) == receipt
    with pytest.raises(ResearchDomainError) as duplicate:
        repo.commit_clipboard_auto(key, second.task_id, receipt.session_revision, answer, commit_guard=nullcontext)
    assert duplicate.value.code == "DUPLICATE_RESPONSE"
    with repo._connection() as db:
        document = json.loads(db.execute("SELECT receipt_json FROM operation_receipts").fetchone()[0])
        assert document["transport"]["transport_version"] == 1
        assert document["transport"]["artifact_sha256"]
        assert db.execute("SELECT version FROM schema_identity").fetchone()[0] == 7
        assert not db.execute("SELECT * FROM response_uploads").fetchall()
    assert repo.get_prompt_text(key, first.task_id) == original


def test_default_host_has_no_capture_capability(tmp_path):
    from io import BytesIO

    service, session, _ = started(tmp_path / "test.db")
    requests = [
        {"v": 1, "id": str(uuid4()), "op": "system.hello", "args": {}},
        {"v": 1, "id": str(uuid4()), "op": "clipboard.capture.start",
         "args": {"session_id": str(session.session_id), "epoch": str(uuid4())}},
    ]
    output = BytesIO()
    assert run(BytesIO(b"".join(map(encode_message, requests))), output, service) == 0
    output.seek(0)
    assert not set(CAPTURE_OPS) & set(read_message(output)["result"]["operations"])
    assert read_message(output)["error"]["code"] == "CAPTURE_UNAVAILABLE"


@pytest.mark.skipif(os.name != "nt", reason="The explicit synthetic gate is Windows-only")
def test_synthetic_gate_requires_both_launch_flags_temp_database_and_extension_origin(tmp_path, monkeypatch):
    import tempfile

    monkeypatch.setattr(tempfile, "gettempdir", lambda: str(tmp_path))
    path = tmp_path / "multillm-auto-fixture" / "research.db"
    monkeypatch.setenv("MULTI_LLM_RESEARCH_DB", str(path))
    monkeypatch.delenv("MULTI_LLM_SYNTHETIC_CLIPBOARD", raising=False)
    assert not synthetic_enabled(path, ORIGIN)
    monkeypatch.setenv("MULTI_LLM_SYNTHETIC_CLIPBOARD", "1")
    assert synthetic_enabled(path, ORIGIN)
    assert not synthetic_enabled(path, "https://chatgpt.com/")
    real_path = tmp_path / "Multi-LLM" / "research.db"
    monkeypatch.setenv("MULTI_LLM_RESEARCH_DB", str(real_path))
    assert not synthetic_enabled(real_path, ORIGIN)


def test_stale_context_and_expired_lease_cannot_supply_a_probe():
    current_time = [0]
    capture = ClipboardCapture(None, None, None, "session", "worker", ORIGIN,
                               clock=lambda: current_time[0], ttl=1)
    capture.pending = 7
    capture.invalidate(2)
    capture.supply(7, 1, Context(1, "task", "alice", 1, 2, 3, 0))
    capture.supply(6, 2, None)
    assert not capture.reply_ready
    current_time[0] = 2
    capture.supply(7, 2, None)
    assert not capture.reply_ready
    assert not capture.active()
    assert capture.probe() is None


def test_operational_lease_survives_idle_but_cannot_admit_an_old_event():
    current_time = [0]
    reads = []
    events = []
    clipboard = FixtureClipboard(None)
    identity = ClipboardIdentity(2, 91, 92, 25)
    clipboard.identity = lambda: identity
    clipboard.read = lambda *args: reads.append(True)
    capture = ClipboardCapture(None, clipboard, events.append, "session", "worker", ORIGIN,
                               clock=lambda: current_time[0], ttl=None)
    current_time[0] = 3600
    assert capture.active()
    context = Context(0, "task", "alice", 1, 2, 3, 91)
    capture.current = context
    capture.samples.append((3598.9, context))
    capture._candidate(identity, 3599, context)
    assert reads == []
    capture.stop()
    assert not capture.active()


@pytest.mark.parametrize("provider, url", [
    ("chatgpt", "https://chatgpt.com"),
    ("chatgpt", "https://chatgpt.com.attacker.invalid"),
    ("chatgpt", "https://chatgpt.com/path"),
    ("chatgpt", "http://chatgpt.com"),
    ("deepseek", "https://chatgpt.com"),
    ("kimi", "https://www.kimi.com"),
])
def test_capture_context_checks_exact_production_origin_and_mode(provider, url):
    proposed = TabContext(task_id=uuid4(), provider_id=provider, revision=1, window_id=2,
                          tab_id=3, page_origin=url)
    assert proposed.matches(ORIGIN, synthetic=False) is (provider == "chatgpt" and url == "https://chatgpt.com")
    assert not proposed.matches(ORIGIN, synthetic=True)
    fixture = proposed.model_copy(update={"page_origin": None,
                                          "fixture_url": ORIGIN + "synthetic-copy.html#" + provider})
    assert fixture.matches(ORIGIN, synthetic=True)
    assert not fixture.matches(ORIGIN, synthetic=False)


def test_stale_scope_and_manual_rpc_cannot_impersonate_auto(tmp_path):
    service, session, tasks = started(tmp_path / "test.db")
    task = tasks["alice"]
    with pytest.raises(ResearchDomainError) as scope:
        service.repository.commit_clipboard_auto(session.session_id, task.task_id, session.revision,
                                                 wrapped("b" * 64, "alice", "synthetic"), commit_guard=nullcontext)
    assert scope.value.code == "STALE_SCOPE"
    with pytest.raises(ResearchDomainError, match="Unsupported response source"):
        service.commit_upload(uuid4(), session_id=session.session_id, task_id=task.task_id,
                              expected_revision=session.revision, idempotency_key="spoof",
                              source_type="clipboard_auto", reported_model=None)
    assert not service.list_responses(session.session_id)


class FixtureClipboard:
    """Test fixture controlled out of band by sequence and fixture names only."""
    chrome_pid = 25

    def __init__(self, path):
        self.path = path
        self.stopped = Event()

    def state(self):
        return json.loads(self.path.read_text(encoding="utf-8"))

    def identity(self):
        state = self.state()
        return ClipboardIdentity(state["sequence"], state.get("hwnd", 91), state.get("owner", 92), state.get("pid", 25))

    def context_window(self):
        return 91 if self.state().get("hwnd", 91) == 91 else None

    def start(self, offer):
        previous = self.identity().sequence

        def watch():
            nonlocal previous
            while not self.stopped.wait(0.01):
                identity = self.identity()
                if identity.sequence != previous:
                    previous = identity.sequence
                    offer(identity, time.monotonic())

        self.thread = Thread(target=watch, daemon=True)
        self.thread.start()

    def stop(self):
        self.stopped.set()
        self.thread.join(1)

    def read(self, expected, allowed):
        if not allowed():
            return None
        state = self.state()
        with self.path.with_suffix(".reads").open("a", encoding="utf-8") as file:
            file.write(str(state["sequence"]) + "\n")
        if state["sample"] == "invalid":
            return PRIVATE_TEST_TEXT
        return wrapped(state["scope"], state["provider"], f"Synthetic fixture {state['sample']}")


class NativeClient:
    def __init__(self, process, synthetic):
        self.process, self.queue = process, Queue()
        self.generation = 0
        self.context, self.lease = None, None
        self.frames = []
        self.synthetic = synthetic

        def receive():
            while (frame := read_message(process.stdout)) is not None:
                self.queue.put(frame)

        Thread(target=receive, daemon=True).start()

    def send(self, op, args):
        request_id = str(uuid4())
        write_message(self.process.stdin, {"v": 1, "id": request_id, "op": op, "args": args})
        return request_id

    def until(self, predicate):
        deadline = time.monotonic() + 6
        while time.monotonic() < deadline:
            packet = self.queue.get(timeout=max(0.01, deadline - time.monotonic()))
            self.frames.append(packet)
            if packet.get("event") == "clipboard.capture.probe":
                self.send("clipboard.capture.context", {**self.lease, "probe_id": packet["probe_id"],
                                                        "generation": self.generation, "context": self.context})
            if predicate(packet):
                return packet
        pytest.fail("Native clipboard event not observed")

    def request(self, op, args):
        request_id = self.send(op, args)
        return self.until(lambda frame: frame.get("id") == request_id)

    def select(self, task=None, revision=None):
        self.generation += 1
        self.context = None if task is None else {
            "task_id": str(task.task_id), "provider_id": task.provider_id, "revision": revision,
            "window_id": 1, "tab_id": self.generation + 1,
            **({"fixture_url": ORIGIN + "synthetic-copy.html#" + task.provider_id} if self.synthetic
               else {"page_origin": CLIPBOARD_ORIGINS[task.provider_id]}),
        }
        self.send("clipboard.capture.invalidate", {**self.lease, "generation": self.generation})


def update_fixture(path, sequence, **values):
    target = path.with_suffix(".next")
    target.write_text(json.dumps({"sequence": sequence, **values}), encoding="utf-8")
    for _ in range(10):
        try:
            target.replace(path)
            return
        except PermissionError:
            time.sleep(0.005)
    target.replace(path)


@pytest.mark.parametrize("synthetic", [True, False], ids=["fixture-origin", "operational-origin"])
def test_native_port_sequential_capture_pause_resume_and_privacy(tmp_path, synthetic):
    db = tmp_path / "test.db"
    fixture = tmp_path / "fixture.json"
    update_fixture(fixture, 10)
    service, session, tasks = started(db, perplexity="Synthetic optional search")
    sid = str(session.session_id)
    command = [sys.executable, "-u", str(Path(__file__).resolve()), str(db), str(fixture),
               "synthetic" if synthetic else "operational"]
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as process:
        client = NativeClient(process, synthetic)
        try:
            hello = client.request("system.hello", {})
            assert set(CAPTURE_OPS) <= set(hello["result"]["operations"])
            started_reply = client.request("clipboard.capture.start", {"session_id": sid, "epoch": str(uuid4())})
            client.lease = {key: started_reply["result"][key] for key in ("lease_id", "epoch")}
            assert not client.request("session.get", {"session_id": sid})["ok"]
            revision, sequence = session.revision, 10
            expected_reads = []
            for phase in ("R0", "S1", "S1_REVIEW", "S2"):
                phase_tasks = [task for task in service.list_tasks(sid) if task.phase == phase]
                for task in phase_tasks:
                    provider = task.provider_id
                    client.select(task, revision)
                    # Drive several pre-event probes to establish the required context age.
                    warm_until = time.monotonic() + 0.22
                    client.until(lambda frame: frame.get("event") == "clipboard.capture.probe"
                                 and time.monotonic() >= warm_until)
                    scope = service.repository.clipboard_target(sid, task.task_id, revision)[1]
                    if sequence == 10:
                        sequence += 1
                        update_fixture(fixture, sequence, sample="invalid")
                        expected_reads.append(str(sequence))
                        client.until(lambda frame: frame.get("code") == "INVALID_ENVELOPE")
                    sequence += 1
                    update_fixture(fixture, sequence, sample=f"{phase}-{provider}",
                                   provider="unknown" if provider == "deepseek" else provider, scope=scope)
                    expected_reads.append(str(sequence))
                    receipt = client.until(lambda frame: frame.get("event") == "clipboard.response.committed")["receipt"]
                    assert receipt["task"]["provider_id"] == provider
                    revision = receipt["session_revision"]
                    if sequence == 12:
                        client.select()
                        client.until(lambda frame: frame.get("state") == "SUSPENDED")
                        sequence += 1
                        update_fixture(fixture, sequence, sample="invalid", hwnd=302)
                        warm_until = time.monotonic() + 0.1
                        client.until(lambda frame: frame.get("event") == "clipboard.capture.probe"
                                     and time.monotonic() >= warm_until)
                        update_fixture(fixture, sequence, sample="invalid")
                if phase != "S2":
                    advanced = service.advance(sid, expected_revision=revision, idempotency_key=f"advance:{phase}")
                    revision = advanced.revision
            assert service.get(sid).phase == "DONE"
            assert service.get(sid).status == "COMPLETED"
            client.until(lambda frame: frame.get("state") == "DISABLED")
            assert len(service.list_responses(sid)) == 13
            assert fixture.with_suffix(".reads").read_text().splitlines() == expected_reads
            assert PRIVATE_TEST_TEXT not in json.dumps(client.frames)
        finally:
            process.stdin.close()
            try:
                assert process.wait(timeout=3) == 0
            except subprocess.TimeoutExpired:
                process.kill()
                raise
        assert PRIVATE_TEST_TEXT.encode() not in process.stderr.read()


@pytest.mark.skipif(os.name != "nt", reason="Native clipboard lock release requires Windows")
def test_watchdog_releases_actual_win32_lock(tmp_path):
    ready = tmp_path / "clipboard-lock.ready"
    process = subprocess.run([sys.executable, "-u", str(Path(__file__).resolve()), "--watchdog", str(ready)],
                             check=False, capture_output=True, timeout=5)
    assert ready.read_text() == "held" and process.returncode == 70
    clipboard = Win32Clipboard(None)
    assert clipboard.open(None)
    assert clipboard.close()


def hold_and_hang(path):
    class Holder(Win32Clipboard):
        def read(self, expected, allowed):
            if not self.open(None):
                raise RuntimeError("The test could not acquire the Win32 clipboard")
            path.write_text("held")
            Event().wait()

    timer = ClipboardCapture(None, Holder(None), None, "test", "test", "")
    timer._bounded_read(None, lambda: True)


if __name__ == "__main__":
    if sys.argv[1] == "--watchdog":
        hold_and_hang(Path(sys.argv[2]))
    else:
        source, sink = _binary_stdio()
        raise SystemExit(run(source, sink, ResearchSessionService(sys.argv[1]), origin=ORIGIN,
                             capture_factory=lambda: FixtureClipboard(Path(sys.argv[2])),
                             synthetic=sys.argv[3] == "synthetic"))
