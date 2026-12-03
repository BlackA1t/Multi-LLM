import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { SessionController, UiBridgeError } from "../src/state/session-controller";
import type { ResearchSession, ResearchTask, ResponseReceipt } from "../src/native/contracts";
import { useResearch } from "../src/ui/shared/use-research";

const session: ResearchSession = {
  session_id: "123e4567-e89b-42d3-a456-426614174000",
  question: "Синтетический вопрос",
  title: "Тест",
  perplexity_prompt: null,
  intake_version: 1,
  phase: "DRAFT",
  status: "ACTIVE",
  revision: 4,
  gap_reason: null,
  created_at: "2026-11-14T00:00:00Z",
  updated_at: "2026-11-14T00:00:00Z",
};

const task: ResearchTask = {
  task_id: "223e4567-e89b-42d3-a456-426614174000",
  session_id: session.session_id,
  round_id: "323e4567-e89b-42d3-a456-426614174000",
  phase: "R0",
  kind: "R0_RESPONSE",
  provider_id: "gemini",
  role: "independent_gemini",
  ordinal: 0,
  status: "PROMPT_READY",
  gap_reason: null,
  revision: 0,
  created_at: session.created_at,
  updated_at: session.updated_at,
};

describe("SessionController", () => {
  const sendMessage = chrome.runtime.sendMessage as unknown as ReturnType<typeof vi.fn>;

  beforeEach(() => sendMessage.mockReset());

  it("lets the server select the fixed R0 assignments and preserves a logical action key", () => {
    const controller = new SessionController();
    const command = controller.startCommand(session, "logical-action-key");
    expect(command.args.idempotency_key).toBe("logical-action-key");
    expect(command.args.expected_revision).toBe(4);
    expect(command.args).not.toHaveProperty("assignments");
    expect(controller.advanceCommand(session, "gap-key", "  explicit gap  ").args).toMatchObject({
      idempotency_key: "gap-key", gap_reason: "explicit gap",
    });
  });

  it("sends result-based IPC and surfaces typed errors", async () => {
    sendMessage.mockResolvedValueOnce({
      ok: true, result: session, connectionState: "CONNECTED",
    });
    await expect(new SessionController().get(session.session_id)).resolves.toEqual(session);

    sendMessage.mockResolvedValueOnce({
      ok: false,
      error: { code: "STALE_REVISION", message: "changed", retryable: true },
      connectionState: "CONNECTED",
    });
    await expect(new SessionController().get(session.session_id)).rejects.toMatchObject({
      detail: { code: "STALE_REVISION" },
    });
  });

  it("chunks a long response and retries a lost commit ACK with the same logical mutation", async () => {
    const active = { ...session, phase: "R0" as const };
    const text = "🚀".repeat(9_000);
    const controller = new SessionController();
    sendMessage
      .mockResolvedValueOnce({
        ok: true,
        result: {
          upload_id: "423e4567-e89b-42d3-a456-426614174000",
          task_id: task.task_id,
          mode: "create",
          size_bytes: new TextEncoder().encode(text).byteLength,
          sha256: "a".repeat(64),
          next_index: 0,
          expires_at: session.updated_at,
        },
        connectionState: "CONNECTED",
      })
      .mockResolvedValueOnce({ ok: true, result: { next_index: 1 }, connectionState: "CONNECTED" })
      .mockResolvedValueOnce({ ok: true, result: { next_index: 2 }, connectionState: "CONNECTED" })
      .mockResolvedValueOnce({
        ok: false,
        error: { code: "DISCONNECTED", message: "lost ACK", retryable: true },
        connectionState: "DISCONNECTED",
      });
    await expect(controller.importResponse(active, task, text, "create", "same-key")).rejects.toMatchObject({
      detail: { code: "DISCONNECTED" },
    });

    const receivedTask = { ...task, status: "RECEIVED" as const };
    const receipt = {
      response: {
        result_id: "523e4567-e89b-42d3-a456-426614174000",
        task_id: task.task_id,
        version: 1,
        source_type: "clipboard_manual",
        reported_model: null,
        size_bytes: new TextEncoder().encode(text).byteLength,
        sha256: "b".repeat(64),
        created_at: session.updated_at,
      },
      task: receivedTask,
      session_revision: 5,
    };
    sendMessage.mockResolvedValueOnce({ ok: true, result: receipt, connectionState: "CONNECTED" });
    await expect(controller.importResponse({ ...active, revision: 5 }, task, text, "create", "same-key")).resolves.toEqual(receipt);

    const operations = sendMessage.mock.calls.map(([message]) => message.op);
    expect(operations).toEqual([
      "response.upload.begin", "response.upload.part", "response.upload.part",
      "response.upload.commit", "response.upload.commit",
    ]);
    const commits = sendMessage.mock.calls.filter(([message]) => message.op === "response.upload.commit");
    expect(commits[0][0].args.idempotency_key).toBe("same-key");
    expect(commits[1][0].args).toEqual(commits[0][0].args);
  });

  it("reuses the original import after refresh already displays the saved response", async () => {
    const active = { ...session, phase: "R0" as const };
    const saved: ResponseReceipt = {
      response: {
        result_id: "523e4567-e89b-42d3-a456-426614174000", task_id: task.task_id,
        version: 1, source_type: "clipboard_manual", reported_model: null,
        size_bytes: 8, sha256: "a".repeat(64), created_at: session.updated_at,
      },
      task: { ...task, status: "RECEIVED" },
      session_revision: 5,
    };
    vi.spyOn(SessionController.prototype, "reconnect").mockResolvedValue("CONNECTED");
    vi.spyOn(SessionController.prototype, "list").mockResolvedValue({ items: [], next_cursor: null });
    const get = vi.spyOn(SessionController.prototype, "get").mockResolvedValue(active);
    const tasks = vi.spyOn(SessionController.prototype, "tasks").mockResolvedValue([task]);
    const responses = vi.spyOn(SessionController.prototype, "responses").mockResolvedValue([]);
    const send = vi.spyOn(SessionController.prototype, "importResponse")
      .mockRejectedValueOnce(new UiBridgeError(
        { code: "DISCONNECTED", message: "lost ACK", retryable: true }, "DISCONNECTED",
      ))
      .mockResolvedValueOnce(saved);
    try {
      await chrome.storage.local.set({ activeSessionId: active.session_id });
      const { result } = renderHook(() => useResearch());
      await waitFor(() => expect(result.current.session).toEqual(active));
      await act(async () => {
        await expect(result.current.importResponse(task, "response", "create")).rejects.toThrow("lost ACK");
      });
      get.mockResolvedValue({ ...active, revision: 5 });
      tasks.mockResolvedValue([saved.task]);
      responses.mockResolvedValue([saved.response]);
      await act(async () => { await result.current.refreshSession(); });
      await act(async () => {
        await expect(result.current.importResponse(saved.task, "response", "revise", 1)).resolves.toEqual(saved);
      });
      const [initial, retry] = send.mock.calls;
      expect(retry).toEqual([active, saved.task, "response", "create", initial[4], undefined]);
    } finally {
      await chrome.storage.local.remove("activeSessionId");
      vi.restoreAllMocks();
    }
  });
});
