from __future__ import annotations

import os
from pathlib import Path
import sys
from threading import Lock

from pydantic import ValidationError

from .clipboard_capture import CAPTURE_OPS, EXTENSION_ORIGIN, synthetic_enabled
from .clipboard_listener import Win32Clipboard, chrome_parent
from .clipboard_port import ClipboardPort
from .native_protocol import FrameError, NativeDispatcher, RequestEnvelope, read_message, write_message
from .service import ResearchSessionService
from .workflow import ResearchDomainError


def _binary_stdio() -> tuple[object, object]:
    if os.name == "nt":
        import msvcrt

        msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
        msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)
    return sys.stdin.buffer, sys.stdout.buffer


def _database_path() -> Path:
    configured = os.environ.get("MULTI_LLM_RESEARCH_DB")
    if configured is not None:
        if not configured.strip():
            raise RuntimeError("MULTI_LLM_RESEARCH_DB must not be empty")
        path = Path(configured).expanduser()
        if not path.is_absolute():
            raise RuntimeError("MULTI_LLM_RESEARCH_DB must be an absolute path")
    else:
        local_app_data = os.environ.get("LOCALAPPDATA")
        if not local_app_data or not local_app_data.strip():
            raise RuntimeError("LOCALAPPDATA is unavailable for the research database")
        base = Path(local_app_data).expanduser()
        if not base.is_absolute() or base == Path(base.anchor):
            raise RuntimeError("LOCALAPPDATA is invalid for the research database")
        path = base / "Multi-LLM" / "research-v2.db"
    path.parent.mkdir(parents=True, exist_ok=True)
    return path


def run(stdin: object, stdout: object, service: ResearchSessionService, *,
        origin="", capture_factory=None, synthetic=False) -> int:
    dispatcher = NativeDispatcher(service)
    write_lock = Lock()

    def emit(message):
        with write_lock:
            write_message(stdout, message)

    port = ClipboardPort(service, origin, emit, capture_factory, synthetic=synthetic)
    try:
        while True:
            try:
                raw = read_message(stdin)  # type: ignore[arg-type]
            except FrameError as exc:
                emit(dispatcher.error(None, exc.code, str(exc), exc.retryable))
                continue
            if raw is None:
                return 0
            operation = raw.get("op")
            if operation in CAPTURE_OPS:
                try:
                    request = RequestEnvelope.model_validate(raw)
                    if request.v != 1:
                        raise ResearchDomainError("UNSUPPORTED_VERSION", "Unsupported native protocol version")
                    result = port.execute(operation, request.args)
                    response = {"v": 1, "id": str(request.id), "ok": True, "result": result}
                except ValidationError:
                    request_id = raw.get("id")
                    response = dispatcher.error(request_id if isinstance(request_id, str) else None,
                                                "BAD_REQUEST", "Invalid clipboard request", False)
                except ResearchDomainError as error:
                    response = dispatcher.error(raw.get("id"), error.code, str(error), error.retryable)
            elif port.capture:
                response = dispatcher.error(raw.get("id"), "BAD_REQUEST", "Capture connection only", False)
            else:
                port.main_role |= operation != "system.hello"
                response = dispatcher.dispatch(raw)
                if operation == "system.hello" and capture_factory and response["ok"]:
                    response["result"]["operations"].extend(CAPTURE_OPS)
            try:
                emit(response)
            except FrameError as exc:
                request_id = response.get("id") if isinstance(response.get("id"), str) else None
                fallback = dispatcher.error(request_id, exc.code, str(exc), exc.retryable)
                emit(fallback)
            if operation == "clipboard.capture.start" and response["ok"]:
                port.capture.start()
    except Exception:
        print("multi-llm-native-host: INTERNAL_ERROR", file=sys.stderr)
        return 1
    finally:
        if port.capture:
            port.capture.stop_after_eof()


def main() -> None:
    stdin, stdout = _binary_stdio()
    path = _database_path()
    service = ResearchSessionService(path)
    origin = sys.argv[1] if len(sys.argv) > 1 else ""
    synthetic = os.environ.get("MULTI_LLM_SYNTHETIC_CLIPBOARD") == "1"
    capture_allowed = (os.name == "nt" and EXTENSION_ORIGIN.fullmatch(origin)
                       and (not synthetic or synthetic_enabled(path, origin)))
    pid = chrome_parent() if capture_allowed else None
    raise SystemExit(run(stdin, stdout, service, origin=origin,
                         capture_factory=(lambda: Win32Clipboard(pid)) if pid else None, synthetic=synthetic))


if __name__ == "__main__":
    main()
