"""A revocable research permission and one admission decision per clipboard event."""
from collections import deque
from contextlib import contextmanager
from dataclasses import dataclass
import os
from pathlib import Path
import re
import tempfile
from threading import Condition, Lock, Thread, Timer
import time
from uuid import uuid4

from .response_envelope import parse_response
from .workflow import ResearchDomainError

GUARD, MAX_CONTEXT_AGE, MAX_EVENT_AGE = 0.080, 0.250, 0.500
RESEARCH_TTL = 300
EXTENSION_ORIGIN = re.compile(r"chrome-extension://[a-p]{32}/")
CAPTURE_OPS = (
    "clipboard.capture.start", "clipboard.capture.context", "clipboard.capture.invalidate",
    "clipboard.capture.stop", "clipboard.prompt.copy",
)


def synthetic_enabled(database, origin):
    """Keep the synthetic trust mode scoped to an explicitly configured temporary database."""
    if (os.name != "nt" or os.environ.get("MULTI_LLM_SYNTHETIC_CLIPBOARD") != "1"
            or not EXTENSION_ORIGIN.fullmatch(origin)):
        return False
    configured = os.environ.get("MULTI_LLM_RESEARCH_DB")
    try:
        path = Path(database).resolve()
        relative = path.relative_to(Path(tempfile.gettempdir()).resolve())
        directly_configured = configured and path == Path(configured).resolve()
    except (OSError, ValueError):
        return False
    return bool(directly_configured and len(relative.parts) == 2
                and relative.parts[0].startswith("multillm-auto-") and relative.parts[1] == "research.db")


@dataclass(frozen=True)
class Context:
    generation: int
    task_id: str
    provider_id: str
    revision: int
    window_id: int
    tab_id: int
    hwnd: int


class ClipboardCapture:
    def __init__(self, repository, clipboard, emit, session_id, epoch, origin, *,
                 clock=time.monotonic, ttl=RESEARCH_TTL, terminate=os._exit):
        self.repo, self.clipboard, self.emit = repository, clipboard, emit
        self.session_id, self.epoch, self.origin = session_id, epoch, origin
        self.clock, self.terminate = clock, terminate
        self.expires = None if ttl is None else clock() + ttl
        self.lease_id = uuid4().hex
        self.condition = Condition()
        self.stopped = False
        self.generation = 0
        self.probe_id = 0
        self.pending = None
        self.reply = None
        self.reply_ready = False
        self.current = None
        self.samples = deque(maxlen=32)
        self.event = None
        self.baseline = 0
        self.state = None
        self.worker = Thread(target=self._run, daemon=True)

    def message(self, event, **values):
        self.emit({"v": 1, "event": event, "session_id": self.session_id,
                   "lease_id": self.lease_id, "epoch": self.epoch, **values})

    def set_state(self, state, provider_id=None):
        key = (state, provider_id)
        if self.state != key:
            self.state = key
            self.message("clipboard.capture.state", state=state, provider_id=provider_id)

    def start(self):
        self.clipboard.start(self.offer)
        self.worker.start()

    def stop(self):
        with self.condition:
            self.stopped = True
            self.current = self.event = None
            self.condition.notify_all()

    def invalidate(self, generation):
        with self.condition:
            if generation > self.generation:
                self.generation = generation
                self.current = self.event = None
                self.samples.clear()
                self.condition.notify_all()

    def stop_after_eof(self):
        self.stop()
        if self.worker.is_alive():
            self.worker.join(1.7)
            if self.worker.is_alive():
                self.terminate(71)

    def supply(self, probe_id, generation, context):
        with self.condition:
            if self.pending != probe_id or generation != self.generation or self.reply_ready or not self.active():
                return
            self.reply = context
            self.reply_ready = True
            self.condition.notify_all()

    def offer(self, identity, observed_at):
        with self.condition:
            if self.current and self.active() and identity.sequence and identity.sequence != self.baseline:
                if self.event and self.event[0].sequence != identity.sequence:
                    self.baseline, self.event = identity.sequence, None
                elif not self.event:
                    self.event = (identity, observed_at)
                self.condition.notify_all()

    def active(self):
        return not self.stopped and (self.expires is None or self.clock() < self.expires)

    def probe(self):
        with self.condition:
            if not self.active():
                return None
            self.probe_id += 1
            self.pending = self.probe_id
            self.reply_ready = False
            generation = self.generation
        self.message("clipboard.capture.probe", probe_id=self.probe_id)
        with self.condition:
            self.condition.wait_for(lambda: self.reply_ready or not self.active()
                                    or generation != self.generation, timeout=0.15)
            self.pending = None
            if not self.reply_ready or not self.active() or generation != self.generation:
                return None
            value = self.reply
        if not value or value.generation != generation:
            return None
        hwnd = self.clipboard.context_window()
        if not hwnd:
            return None
        return Context(value.generation, value.task_id, value.provider_id, value.revision,
                       value.window_id, value.tab_id, hwnd)

    def _run(self):
        try:
            while self.active():
                if self.repo.get_session(self.session_id).status != "ACTIVE":
                    break
                observed = self.probe()
                with self.condition:
                    if not self.active():
                        break
                    if observed is not None and observed.generation != self.generation:
                        observed = None
                    if observed != self.current:
                        self.current = observed
                        self.baseline = self.clipboard.identity().sequence
                        self.samples.clear()
                        self.event = None
                    if observed:
                        self.samples.append((self.clock(), observed))
                    event, self.event = self.event, None
                self.set_state("WAITING" if observed else "SUSPENDED", observed.provider_id if observed else None)
                if event and observed:
                    self._candidate(*event, observed)
                with self.condition:
                    if not self.event and self.active():
                        self.condition.wait(0.045)
        except Exception:
            self.message("clipboard.capture.rejected", code="CAPTURE_FAILED")
        finally:
            self.stop()
            try:
                self.clipboard.stop()
            finally:
                self.set_state("DISABLED")

    def _candidate(self, identity, observed_at, context):
        # Consume this sequence even if parsing or validation subsequently refuses it.
        with self.condition:
            if identity.sequence == self.baseline:
                return
            self.baseline = identity.sequence
            prior = any(item == context and GUARD <= observed_at - sampled <= MAX_CONTEXT_AGE
                        for sampled, item in self.samples)
        if (not prior or not identity.owner or identity.owner_pid != self.clipboard.chrome_pid
                or identity.foreground != context.hwnd):
            return

        def admitted():
            return (self.active() and self.current == context and self.generation == context.generation
                    and 0 <= self.clock() - observed_at <= MAX_EVENT_AGE
                    and self.clipboard.identity() == identity)

        self.set_state("VALIDATING", context.provider_id)
        try:
            until = observed_at + GUARD
            with self.condition:
                while admitted() and self.clock() < until:
                    self.condition.wait(until - self.clock())
            if not admitted() or self.probe() != context:
                return
            provider, scope = self.repo.clipboard_target(self.session_id, context.task_id, context.revision)
            if provider != context.provider_id or not admitted():
                return
            raw = self._bounded_read(identity, admitted)
            if raw is None or not admitted():
                return
            envelope = parse_response(raw)
            if envelope is None:
                raise ResearchDomainError("INVALID_ENVELOPE", "Invalid response boundaries")
            if envelope.scope != scope or envelope.provider not in {provider, "unknown"}:
                raise ResearchDomainError("CONTEXT_MISMATCH", "Clipboard answer does not match assignment")
            if self.probe() != context or not admitted():
                return

            @contextmanager
            def commit_guard():
                # The revoke and COMMIT linearization use the same lock.
                with self.condition:
                    if not admitted():
                        raise ResearchDomainError("CAPTURE_REVOKED", "Clipboard permission expired or changed")
                    yield

            self.set_state("COMMITTING", context.provider_id)
            receipt = self.repo.commit_clipboard_auto(self.session_id, context.task_id, context.revision, raw,
                                                      commit_guard=commit_guard)
            self.message("clipboard.response.committed", receipt=receipt.model_dump(mode="json"))
        except ResearchDomainError as error:
            self.message("clipboard.capture.rejected", code=error.code)

    def _bounded_read(self, identity, admitted):
        lock = Lock()
        reading = True

        def expire():
            with lock:
                if reading:
                    self.terminate(70)

        watchdog = Timer(0.6, expire)
        watchdog.daemon = True
        watchdog.start()
        try:
            return self.clipboard.read(identity, admitted)
        finally:
            with lock:
                reading = False
            watchdog.cancel()
