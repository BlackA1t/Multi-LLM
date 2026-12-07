import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

describe("Manifest V3 permissions", () => {
  const manifest = JSON.parse(readFileSync(resolve("public/manifest.json"), "utf8"));

  it("uses only the approved permissions and no site access", () => {
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.permissions).toEqual(["sidePanel", "nativeMessaging", "storage", "tabGroups"]);
    expect(manifest.optional_permissions).toEqual(["clipboardRead"]);
    expect(manifest).not.toHaveProperty("host_permissions");
    expect(manifest).not.toHaveProperty("content_scripts");
    expect(manifest).not.toHaveProperty("externally_connectable");
    expect(manifest).not.toHaveProperty("optional_host_permissions");
  });

  it("declares a local side panel and module service worker", () => {
    expect(manifest.side_panel.default_path).toBe("sidepanel.html");
    expect(manifest.background).toEqual({ service_worker: "background.js", type: "module" });
    expect(manifest.action.default_title).toBe("Открыть Multi-LLM");
    expect(manifest.action).not.toHaveProperty("default_popup");
    expect(manifest).not.toHaveProperty("chrome_url_overrides");
  });

  it("binds the extension action to the side panel on install or update", async () => {
    const addListener = vi.fn<(callback: () => void) => void>();
    const setPanelBehavior = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("chrome", {
      ...chrome, runtime: { ...chrome.runtime, onInstalled: { addListener } },
      sidePanel: { setPanelBehavior },
    });
    try {
      await import("../src/background");
      expect(addListener).toHaveBeenCalledOnce();
      addListener.mock.calls[0][0]();
      expect(setPanelBehavior).toHaveBeenCalledExactlyOnceWith({ openPanelOnActionClick: true });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
