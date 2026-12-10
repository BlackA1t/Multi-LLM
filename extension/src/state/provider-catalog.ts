export interface ProviderDefinition {
  id: string;
  label: string;
  officialUrl: string;
}

export const PROVIDERS: readonly ProviderDefinition[] = Object.freeze([
  { id: "chatgpt", label: "ChatGPT", officialUrl: "https://chatgpt.com/" },
  { id: "perplexity", label: "Perplexity", officialUrl: "https://www.perplexity.ai/" },
  { id: "deepseek", label: "DeepSeek", officialUrl: "https://chat.deepseek.com/" },
  { id: "qwen", label: "Qwen", officialUrl: "https://chat.qwen.ai/" },
  { id: "gigachat", label: "GigaChat", officialUrl: "https://giga.chat/" },
  { id: "alice", label: "Алиса", officialUrl: "https://alice.yandex.ru/" },
  { id: "grok", label: "Grok", officialUrl: "https://grok.com/" },
  { id: "gemini", label: "Gemini", officialUrl: "https://gemini.google.com/" },
  { id: "copilot", label: "Copilot", officialUrl: "https://copilot.microsoft.com/" },
  { id: "zai", label: "Z.ai (GLM)", officialUrl: "https://chat.z.ai/" },
  { id: "claude", label: "Claude", officialUrl: "https://claude.ai/" },
]);

// Existing roster v2 tasks retain their labels and manual links, including in unfinished sessions.
const HISTORICAL_REVIEWERS: readonly ProviderDefinition[] = [
  { id: "kimi", label: "Kimi", officialUrl: "https://www.kimi.com/" },
  { id: "mistral", label: "Mistral", officialUrl: "https://chat.mistral.ai/" },
];

export function providerById(id: string | null): ProviderDefinition | undefined {
  return PROVIDERS.find((provider) => provider.id === id)
    ?? HISTORICAL_REVIEWERS.find((provider) => provider.id === id);
}

export function clipboardOrigin(id: string): string | undefined {
  const provider = PROVIDERS.find((item) => item.id === id);
  return provider && new URL(provider.officialUrl).origin;
}

export function matchesClipboardOrigin(url: string | undefined, origin: string): boolean {
  if (!url?.startsWith("https://")) return false;
  try {
    const parsed = new URL(url);
    return parsed.origin === origin && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}
