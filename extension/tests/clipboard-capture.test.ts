import { describe, expect, it, vi } from "vitest";
import { parseCaptureEvent, requestClipboardOrigin, SYNTHETIC_CLIPBOARD } from "../src/state/clipboard-capture";
import { clipboardOrigin, matchesClipboardOrigin } from "../src/state/provider-catalog";

const lease = { session_id: "session", lease_id: "abcdefgh", epoch: "worker" };
const frame = { v: 1, ...lease };

describe("clipboard channel", () => {
  it("uses the operational origin gate outside the dedicated synthetic build mode", () => {
    expect(SYNTHETIC_CLIPBOARD).toBe(false);
  });

  it("requires the exact secure origin after same-tab navigation", () => {
    const origin = clipboardOrigin("chatgpt")!;
    expect(matchesClipboardOrigin("https://chatgpt.com/c/example", origin)).toBe(true);
    for (const url of [undefined, "http://chatgpt.com", "https://chatgpt.com:444", "https://www.chatgpt.com",
      "https://chatgpt.com.invalid", "https://example.invalid/?url=https://chatgpt.com",
      "https://chatgpt.com@outside.invalid", "https://account@chatgpt.com"]) {
      expect(matchesClipboardOrigin(url, origin)).toBe(false);
    }
    expect(clipboardOrigin("kimi")).toBeUndefined();
  });

  it("requests only the selected site and handles deny or browser errors", async () => {
    const request = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error("No gesture"));
    vi.stubGlobal("chrome", { ...chrome, permissions: { request } });
    try {
      expect(await requestClipboardOrigin("chatgpt")).toBe(true);
      expect(await requestClipboardOrigin("deepseek")).toBe(false);
      expect(await requestClipboardOrigin("gemini")).toBe(false);
      expect(await requestClipboardOrigin("mistral")).toBe(false);
      expect(request.mock.calls).toEqual([
        [{ origins: ["https://chatgpt.com/*"] }],
        [{ origins: ["https://chat.deepseek.com/*"] }],
        [{ origins: ["https://gemini.google.com/*"] }],
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("accepts only a well-formed probe scoped to the current session, lease and epoch", () => {
    const probe = { ...frame, event: "clipboard.capture.probe", probe_id: 3 };
    expect(parseCaptureEvent(probe, lease)).toEqual({ type: "probe", id: 3 });
    expect(parseCaptureEvent({ ...probe, v: 2 }, lease)).toBeNull();
    expect(parseCaptureEvent({ ...probe, epoch: "prior" }, lease)).toBeNull();
    expect(parseCaptureEvent({ ...probe, lease_id: "prior" }, lease)).toBeNull();
    expect(parseCaptureEvent({ ...probe, probe_id: "3" }, lease)).toBeNull();
    expect(parseCaptureEvent({ ...probe, clipboard: "private" }, lease)).toBeNull();
  });

  it("rejects unrecognized states, invalid provenance receipts and raw text fields", () => {
    const event = { ...frame, event: "clipboard.capture.state", state: "WAITING", provider_id: "deepseek" };
    expect(parseCaptureEvent(event, lease)).toEqual({ type: "state", state: "WAITING", provider: "deepseek" });
    expect(parseCaptureEvent({ ...event, state: "ARMED" }, lease)).toBeNull();
    expect(parseCaptureEvent({ ...event, provider_id: "invalid label" }, lease)).toBeNull();
    expect(parseCaptureEvent({ ...event, text: "private" }, lease)).toBeNull();
    expect(parseCaptureEvent({ ...frame, event: "clipboard.response.committed", receipt: {} }, lease)).toBeNull();
    const rejected = { ...frame, event: "clipboard.capture.rejected", code: "CONTEXT_MISMATCH" };
    expect(parseCaptureEvent(rejected, lease)).toEqual({ type: "rejected" });
    expect(parseCaptureEvent({ ...rejected, detail: "private" }, lease)).toBeNull();
  });
});
