import { describe, expect, it } from "vitest";

import { providerById, PROVIDERS } from "../src/state/provider-catalog";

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

  it.each([
    ["zai", "Z.ai (GLM)", "https://chat.z.ai/"],
    ["kimi", "Kimi", "https://www.kimi.com/"],
    ["mistral", "Mistral", "https://chat.mistral.ai/"],
    ["claude", "Claude", "https://claude.ai/"],
  ])("resolves the configured official URL for %s", (id, label, url) => {
    expect(providerById(id)).toEqual({ id, label, officialUrl: url });
  });
});
