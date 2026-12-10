"""Compare manual imports with saved material in the caller's write transaction."""

from itertools import groupby
import sqlite3

from .workflow import ResearchDomainError
from .response_envelope import parse_response, transport_copy


_PROVIDER_LABELS = {
    "chatgpt": "ChatGPT", "gemini": "Gemini", "deepseek": "DeepSeek", "qwen": "Qwen",
    "grok": "Grok", "copilot": "Microsoft Copilot", "gigachat": "GigaChat", "alice": "Алиса AI",
    "perplexity": "Perplexity", "zai": "Z.ai (GLM)", "claude": "Claude",
    "kimi": "Kimi", "mistral": "Mistral",
}
_PHASE_LABELS = {
    "R0": "Независимые ответы R0", "S1": "ChatGPT S1",
    "S1_REVIEW": "Независимая проверка S1", "S2": "ChatGPT S2",
}
_PROMPT_ARTIFACTS = """
    SELECT p.task_id, p.prompt_text, t.kind
    FROM research_tasks t JOIN prompt_artifacts p ON p.task_id = t.task_id
    WHERE t.session_id = ?
"""
_OTHER_RESPONSES = """
    SELECT t.provider_id, t.phase, v.response_text
    FROM research_tasks t
    JOIN research_results r ON r.task_id = t.task_id
    JOIN response_revisions v ON v.result_id = r.result_id
    WHERE t.session_id = ? AND t.provider_id != ?
"""
_RESPONSE_ORDER = " ORDER BY v.created_at, v.revision_id"


def _comparison_text(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n").strip(" \t\n")


def _is_saved_prompt(
    connection: sqlite3.Connection, session: sqlite3.Row, candidate: str, digest: str | None
) -> bool:
    session_id = session["session_id"]
    if any(prompt is not None and _comparison_text(prompt) == candidate
           for prompt in (session["question"], session["perplexity_prompt"])):
        return True
    if digest and connection.execute(_PROMPT_ARTIFACTS + " AND p.sha256 = ? LIMIT 1", (session_id, digest)).fetchone():
        return True
    artifacts = connection.execute(_PROMPT_ARTIFACTS + " ORDER BY p.task_id, p.version", (session_id,))
    for _, task_artifacts in groupby(artifacts, key=lambda row: row["task_id"]):
        package_parts = []
        for artifact in task_artifacts:
            prompt = artifact["prompt_text"]
            if _comparison_text(prompt) == candidate:
                return True
            if artifact["kind"] in {"S1_SYNTHESIS", "S1_REVIEW", "S2_SYNTHESIS"}:
                package_parts.append(prompt)
        if package_parts:
            # Builders store each part with a header and one blank line before its body.
            # Compare whole packages in part order, never excerpts from their body.
            if _comparison_text("".join(package_parts)) == candidate:
                return True
            if len(package_parts) > 1 and _comparison_text("\n".join(package_parts)) == candidate:
                return True
            bodies = [part.partition("\n\n") for part in package_parts]
            if all(separator for _, separator, _ in bodies) and _comparison_text(
                "".join(body for _, _, body in bodies)
            ) == candidate:
                return True
    return False


def validate_manual_import(
    connection: sqlite3.Connection, session: sqlite3.Row, task: sqlite3.Row, text: str, digest: str | None
) -> None:
    candidate = _comparison_text(text)
    if _is_saved_prompt(connection, session, candidate, digest):
        raise ResearchDomainError(
            "CLIPBOARD_PROMPT",
            "Импорт отклонён: в буфере обмена находится исследовательский промпт, а не ответ нейросети",
        )
    arguments = (session["session_id"], task["provider_id"])
    matching = connection.execute(
        _OTHER_RESPONSES + " AND v.sha256 = ?" + _RESPONSE_ORDER + " LIMIT 1", (*arguments, digest)
    ).fetchone() if digest else None
    if matching is None:
        rows = connection.execute(_OTHER_RESPONSES + _RESPONSE_ORDER, arguments)
        matching = next((row for row in rows if _comparison_text(row["response_text"]) == candidate), None)
    if matching is not None:
        # Use known catalog labels only, so a response or reported model can never enter diagnostics.
        provider = _PROVIDER_LABELS.get(matching["provider_id"], "Другой участник")
        phase = _PHASE_LABELS.get(matching["phase"], "Историческая стадия")
        raise ResearchDomainError(
            "DUPLICATE_RESPONSE",
            f"Импорт отклонён: этот ответ уже был сохранён в задании {provider}, стадия {phase}",
        )


def validate_auto_import(connection, session, task, raw: str, body: str, scope: str) -> None:
    for candidate in (raw, body):
        validate_manual_import(connection, session, task, candidate, None)
        if _comparison_text(candidate).endswith(_comparison_text(transport_copy("", scope))):
            raise ResearchDomainError("CLIPBOARD_PROMPT", "Clipboard contains a transport prompt")
    for row in connection.execute(_OTHER_RESPONSES, (session["session_id"], task["provider_id"])):
        envelope = parse_response(row["response_text"])
        if envelope and _comparison_text(envelope.body) == _comparison_text(body):
            raise ResearchDomainError("DUPLICATE_RESPONSE", "Clipboard answer was already saved")
