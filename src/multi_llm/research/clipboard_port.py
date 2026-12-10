"""Strict v1 arguments for the separate capture connection."""
from typing import Annotated
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StrictInt, StringConstraints

from .clipboard_capture import ClipboardCapture, Context, RESEARCH_TTL
from .provider_catalog import CLIPBOARD_ORIGINS
from .workflow import ResearchDomainError

Epoch = Annotated[str, StringConstraints(pattern=r"^[a-f0-9-]{36}$")]
Lease = Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{32}$")]
Provider = Annotated[str, StringConstraints(pattern=r"^[a-z0-9_-]{1,32}$")]
Number = Annotated[StrictInt, Field(ge=0, le=2**53 - 1)]


class StrictArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")


class StartArgs(StrictArgs):
    session_id: UUID
    epoch: Epoch


class LeaseArgs(StrictArgs):
    lease_id: Lease
    epoch: Epoch


class InvalidateArgs(LeaseArgs):
    generation: Number


class TabContext(StrictArgs):
    task_id: UUID
    provider_id: Provider
    revision: Number
    window_id: Number
    tab_id: Number
    fixture_url: str | None = Field(default=None, max_length=128)
    page_origin: str | None = Field(default=None, max_length=128)

    def matches(self, origin: str, *, synthetic: bool) -> bool:
        if synthetic:
            return self.page_origin is None and self.fixture_url == f"{origin}synthetic-copy.html#{self.provider_id}"
        return self.fixture_url is None and self.page_origin is not None and (
            self.page_origin == CLIPBOARD_ORIGINS.get(self.provider_id)
        )


class ContextArgs(InvalidateArgs):
    probe_id: Number
    context: TabContext | None


class CopyArgs(StrictArgs):
    session_id: UUID
    expected_revision: Number
    task_id: UUID | None = None
    package_id: UUID | None = None
    part_index: Number | None = None


class ClipboardPort:
    def __init__(self, service, origin, emit, factory, *, synthetic):
        self.service, self.origin, self.emit, self.factory = service, origin, emit, factory
        self.synthetic = synthetic
        self.capture = None
        self.main_role = False

    def execute(self, op, args):
        if self.factory is None:
            raise ResearchDomainError("CAPTURE_UNAVAILABLE", "Clipboard capture is unavailable in this Host configuration")
        if op == "clipboard.prompt.copy" and not self.capture:
            self.main_role = True
            copy = CopyArgs.model_validate(args)
            if bool(copy.task_id) == bool(copy.package_id) or bool(copy.package_id) != (copy.part_index is not None):
                raise ResearchDomainError("BAD_REQUEST", "Invalid clipboard prompt reference")
            text = self.service.repository.clipboard_prompt(
                copy.session_id, copy.expected_revision, task_id=copy.task_id,
                package_id=copy.package_id, part_index=copy.part_index,
            )
            self.service.clipboard_writer(text)
            return {}
        if op == "clipboard.capture.start" and not self.main_role and not self.capture:
            start = StartArgs.model_validate(args)
            session = self.service.get(start.session_id)
            if session.status != "ACTIVE" or session.phase == "DRAFT":
                raise ResearchDomainError("INVALID_PHASE", "Capture requires an active research phase")
            capture = ClipboardCapture(self.service.repository, self.factory(), self.emit,
                                       str(start.session_id), start.epoch, self.origin,
                                       ttl=RESEARCH_TTL if self.synthetic else None)
            self.capture = capture
            return {"lease_id": capture.lease_id, "epoch": capture.epoch, "session_id": capture.session_id}
        if op == "clipboard.capture.context":
            value = ContextArgs.model_validate(args)
            capture = self.require_lease(value)
            candidate = value.context
            context = None
            if candidate and candidate.matches(self.origin, synthetic=self.synthetic):
                context = Context(value.generation, str(candidate.task_id), candidate.provider_id, candidate.revision,
                                  candidate.window_id, candidate.tab_id, 0)
            capture.supply(value.probe_id, value.generation, context)
            return {}
        if op == "clipboard.capture.invalidate":
            value = InvalidateArgs.model_validate(args)
            self.require_lease(value).invalidate(value.generation)
            return {}
        if op == "clipboard.capture.stop":
            self.require_lease(LeaseArgs.model_validate(args)).stop()
            return {}
        raise ResearchDomainError("BAD_REQUEST", "Clipboard operation is invalid for this connection")

    def require_lease(self, value):
        if not self.capture or value.lease_id != self.capture.lease_id or value.epoch != self.capture.epoch:
            raise ResearchDomainError("CAPTURE_REVOKED", "Clipboard lease is unavailable")
        return self.capture
