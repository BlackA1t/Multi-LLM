from __future__ import annotations

from .models import Assignment

LEGACY_REVIEWER_PROVIDERS = ("deepseek", "grok", "gemini")
REVIEWER_PROVIDERS_V2 = ("zai", "kimi", "mistral", "claude")
REVIEWER_PROVIDERS = ("zai", "claude")
CURRENT_REVIEWER_ROSTER = 3
REVIEWER_ROSTERS = {1: LEGACY_REVIEWER_PROVIDERS, 2: REVIEWER_PROVIDERS_V2, 3: REVIEWER_PROVIDERS}

# Production clipboard grants follow the current browser catalog. Historical
# rosters continue to work through the existing manual import path.
CLIPBOARD_ORIGINS = {
    "chatgpt": "https://chatgpt.com",
    "gemini": "https://gemini.google.com",
    "deepseek": "https://chat.deepseek.com",
    "qwen": "https://chat.qwen.ai",
    "grok": "https://grok.com",
    "copilot": "https://copilot.microsoft.com",
    "gigachat": "https://giga.chat",
    "alice": "https://alice.yandex.ru",
    "perplexity": "https://www.perplexity.ai",
    "zai": "https://chat.z.ai",
    "claude": "https://claude.ai",
}

R0_ASSIGNMENTS: tuple[Assignment, ...] = (
    Assignment(provider_id="chatgpt", role="r0_chatgpt"),
    Assignment(provider_id="gemini", role="r0_gemini"),
    Assignment(provider_id="deepseek", role="r0_deepseek"),
    Assignment(provider_id="qwen", role="r0_qwen"),
    Assignment(provider_id="grok", role="r0_grok"),
    Assignment(provider_id="copilot", role="r0_copilot"),
    Assignment(provider_id="gigachat", role="r0_gigachat"),
    Assignment(provider_id="alice", role="r0_alice"),
)

PERPLEXITY_SEARCH_ASSIGNMENT = Assignment(
    provider_id="perplexity", role="search_perplexity"
)
