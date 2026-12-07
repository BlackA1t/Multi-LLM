import { afterEach, describe, expect, it, vi } from "vitest";

import type { Phase, ResearchSession, ResearchTask } from "../src/native/contracts";
import { afterResearchMutation, openAssignment } from "../src/state/confirmed-research";
import { providerById } from "../src/state/provider-catalog";
import { ResearchTabs } from "../src/state/research-tabs";

const r0 = ["chatgpt", "gemini", "deepseek", "qwen", "grok", "copilot", "gigachat", "alice"];

function assignment(provider: string, phase: Phase = "R0"): ResearchTask {
  return {
    task_id: `${phase}-${provider}`, session_id: "research-id", round_id: phase, phase,
    provider_id: provider, role: "research", ordinal: 0,
    kind: phase === "R0" ? (provider === "perplexity" ? "SEARCH_EVIDENCE" : "R0_RESPONSE") : phase,
    status: "PROMPT_READY", gap_reason: null, revision: 0, created_at: "", updated_at: "",
  };
}

function session(phase: Phase, revision: number): ResearchSession {
  return {
    session_id: "research-id", question: "Synthetic", title: null, status: "ACTIVE", phase, revision,
    perplexity_prompt: null, intake_version: 1, gap_reason: null, created_at: "", updated_at: "",
  };
}

function chromeFixture() {
  const saved: Record<string, unknown> = {};
  const live = new Map<number, { id: number; windowId: number }>();
  const groups = new Map<number, { id: number; windowId: number }>();
  let nextId = 1;
  const create = vi.fn(async (_props: chrome.tabs.CreateProperties) => {
    const tab = { id: nextId++, windowId: 7 };
    live.set(tab.id, tab);
    return tab;
  });
  const update = vi.fn();
  const group = vi.fn(async (options: chrome.tabs.GroupOptions) => {
    if (options.groupId !== undefined) return options.groupId;
    const id = nextId++;
    groups.set(id, { id, windowId: 7 });
    return id;
  });
  vi.stubGlobal("chrome", {
    storage: { session: {
      get: async (keys: string | string[]) => Object.fromEntries([keys].flat().map((key) => [key, saved[key]])),
      set: async (values: Record<string, unknown>) => Object.assign(saved, values),
    } },
    tabs: { create, group, update, get: async (id: number) => {
      const tab = live.get(id);
      if (!tab) throw new Error("closed");
      return tab;
    } },
    windows: { update: vi.fn() },
    tabGroups: { get: async (id: number) => groups.get(id), update: vi.fn() },
  });
  return { create, group, live, update };
}

afterEach(() => vi.unstubAllGlobals());

describe("confirmed research workflow", () => {
  it.each([false, true])("opens only assigned tabs after confirmed start (search included: %s)", async (withSearch) => {
    const { create, group, live } = chromeFixture();
    const providers = withSearch ? [...r0, "perplexity"] : r0;
    const started = session("R0", 1);
    const request = vi.fn(async (op: string) => op === "session.get" ? started : {
      items: providers.map((provider) => assignment(provider)),
    });
    const args = { session_id: started.session_id, expected_revision: 0 };
    await afterResearchMutation(request, new ResearchTabs(), "session.create", {}, session("DRAFT", 0));
    await afterResearchMutation(request, new ResearchTabs(), "session.get", args, started);
    expect(create).not.toHaveBeenCalled();
    const worker = new ResearchTabs();
    await Promise.all([
      afterResearchMutation(request, worker, "session.start", args, started),
      afterResearchMutation(request, worker, "session.start", args, started),
    ]);
    expect(create.mock.calls.map(([props]) => props.url)).toEqual(providers.map((provider) => providerById(provider)?.officialUrl));
    expect(group.mock.calls.filter(([options]) => options.createProperties)).toHaveLength(1);
    live.clear();
    await afterResearchMutation(request, new ResearchTabs(), "session.start", args, started);
    expect(create).toHaveBeenCalledTimes(providers.length);
    group.mockRejectedValueOnce(new Error("Grouping unavailable"));
    await openAssignment(request, new ResearchTabs(), started.session_id, "R0-chatgpt");
    expect(create).toHaveBeenCalledTimes(providers.length + 1);
  });

  it("uses the bound ChatGPT tab between stages, including after worker restart", async () => {
    const { create, update } = chromeFixture();
    await new ResearchTabs().open([assignment("chatgpt")], true);
    const restarted = new ResearchTabs();
    await restarted.open([assignment("chatgpt", "S1")], true);
    await restarted.open([assignment("chatgpt", "S2")], true);
    await restarted.open([assignment("chatgpt", "S2")], false);
    expect(create).toHaveBeenCalledExactlyOnceWith({ url: "https://chatgpt.com/", active: false });
    expect(update).toHaveBeenCalledExactlyOnceWith(1, { active: true });
  });

  it.each([["zai", "claude"], ["zai", "kimi", "mistral", "claude"]].map((roster) => ({ roster })))(
    "advances once through the Host gate and opens the returned roster $roster", async ({ roster }) => {
    const { create } = chromeFixture();
    let current = session("S1", 10);
    const received = { ...assignment("chatgpt", "S1"), status: "RECEIVED" };
    const reviewers = roster.map((id) => assignment(id, "S1_REVIEW"));
    const request = vi.fn(async (op: string, _args: Record<string, unknown>) => {
      if (op === "session.get") return current;
      if (op === "task.list") return { items: current.phase === "S1" ? [received] : reviewers };
      if (op === "session.advance") return current = session("S1_REVIEW", 11);
      throw new Error("Unexpected request");
    });
    const receipt = {
      task: received, session_revision: 10,
      response: { result_id: "x", task_id: received.task_id, version: 1, source_type: "web_manual",
        reported_model: null, size_bytes: 10, sha256: "a".repeat(64), created_at: "" },
    };
    const args = { session_id: current.session_id };
    await afterResearchMutation(request, new ResearchTabs(), "response.upload.commit", args, receipt);
    await afterResearchMutation(request, new ResearchTabs(), "response.upload.commit", args, receipt);
    expect(request.mock.calls.filter(([op]) => op === "session.advance")).toEqual([[
      "session.advance", { ...args, expected_revision: 10, idempotency_key: "auto-advance:research-id:10" },
    ]]);
    expect(create.mock.calls.map(([props]) => props.url)).toEqual(reviewers.map((task) => providerById(task.provider_id)?.officialUrl));
  });

  it("waits for selected search, then asks the Host to advance a partial R0", async () => {
    chromeFixture();
    const current = session("R0", 9);
    let search = assignment("perplexity");
    const request = vi.fn(async (op: string) => {
      if (op === "session.get") return current;
      if (op === "task.list") return { items: [...r0.map((id, index) => ({
        ...assignment(id), status: index === 0 ? "RECEIVED" : "SKIPPED_WITH_REASON",
      })), search] };
      throw new Error("Host gate denied");
    });
    const args = { session_id: current.session_id, expected_revision: 8 };
    await afterResearchMutation(request, new ResearchTabs(), "task.skip", args, {});
    expect(request.mock.calls.map(([op]) => op)).toEqual(["session.get", "task.list"]);
    search = { ...search, status: "SKIPPED_WITH_REASON" };
    await expect(afterResearchMutation(request, new ResearchTabs(), "task.skip", args, {})).rejects.toThrow("Host gate denied");
    expect(request.mock.calls.map(([op]) => op).slice(-1)).toEqual(["session.advance"]);
  });
});
