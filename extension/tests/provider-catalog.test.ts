import { describe, expect, it, vi } from "vitest";

import { openOfficialProvider, providerById, PROVIDERS } from "../src/state/provider-catalog";

describe("reviewer web chat links", () => {
  it("uses unique fixed HTTPS destinations without prompt data", () => {
    expect(PROVIDERS).toHaveLength(11);
    expect(PROVIDERS.map(({ id }) => id)).not.toContain("kimi");
    expect(PROVIDERS.map(({ id }) => id)).not.toContain("mistral");
    expect(new Set(PROVIDERS.map(({ id }) => id)).size).toBe(PROVIDERS.length);
    for (const { officialUrl } of PROVIDERS) {
      const url = new URL(officialUrl);
      expect(url.protocol).toBe("https:");
      expect(url.search).toBe("");
      expect(url.hash).toBe("");
    }
  });

  it("opens only the catalog URL after an explicit call", () => {
    const create = chrome.tabs.create as unknown as ReturnType<typeof vi.fn>;
    create.mockClear();
    openOfficialProvider("gemini");
    expect(create).toHaveBeenCalledExactlyOnceWith({ url: "https://gemini.google.com/" });
    expect(() => openOfficialProvider("unknown")).toThrow("Unknown provider");
  });

  it.each([
    ["zai", "Z.ai (GLM)", "https://chat.z.ai/"],
    ["kimi", "Kimi", "https://www.kimi.com/"],
    ["mistral", "Mistral", "https://chat.mistral.ai/"],
    ["claude", "Claude", "https://claude.ai/"],
  ])("opens the configured official URL for %s", (id, label, url) => {
    expect(providerById(id)).toEqual({ id, label, officialUrl: url });
    openOfficialProvider(id);
    expect(chrome.tabs.create).toHaveBeenLastCalledWith({ url });
  });
});
