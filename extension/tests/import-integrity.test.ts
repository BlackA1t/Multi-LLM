import { expect, it, vi } from "vitest";

import { BridgeFailure, NativeBridge } from "../src/native/bridge";
import type { BridgeReply, NativeRequestMessage } from "../src/native/contracts";

it("relays a rejected commit without notifying the panel or advancing the stage", async () => {
  const message = "Импорт отклонён: этот ответ уже был сохранён в задании Gemini, стадия Независимые ответы R0";
  const request = vi.spyOn(NativeBridge.prototype, "request")
    .mockRejectedValue(new BridgeFailure("DUPLICATE_RESPONSE", message));
  const addListener = vi.fn<(handler: (
    request: NativeRequestMessage, sender: chrome.runtime.MessageSender, reply: (result: BridgeReply) => void,
  ) => boolean) => void>();
  const broadcast = vi.fn();
  vi.stubGlobal("chrome", {
    ...chrome,
    runtime: { ...chrome.runtime, onInstalled: { addListener: vi.fn() }, onMessage: { addListener }, sendMessage: broadcast },
  });
  try {
    await import("../src/background");
    const handle = addListener.mock.calls[0][0];
    const args = { session_id: "synthetic-session", task_id: "final-r0-assignment" };
    const response = await new Promise<BridgeReply>((resolve) => {
      expect(handle({ kind: "native.request", op: "response.upload.commit", args }, {
        id: chrome.runtime.id, url: `chrome-extension://${chrome.runtime.id}/sidepanel.html`,
      }, resolve)).toBe(true);
    });
    expect(response.ok).toBe(false);
    expect(response.error).toEqual({ code: "DUPLICATE_RESPONSE", message, retryable: false });
    expect(request).toHaveBeenCalledExactlyOnceWith("response.upload.commit", args);
    expect(broadcast).not.toHaveBeenCalled();
  } finally {
    request.mockRestore();
    vi.unstubAllGlobals();
  }
});
