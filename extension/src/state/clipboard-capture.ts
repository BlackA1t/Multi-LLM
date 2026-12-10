import { NativeBridge } from "../native/bridge";
import { isResearchSession, isResponseReceipt, isTaskListResult, type ResponseReceipt } from "../native/contracts";
import { bindingKey } from "./research-tabs";

export const SYNTHETIC_CLIPBOARD = import.meta.env.MODE === "clipboard-synthetic";
const OPERATIONS = ["clipboard.capture.start", "clipboard.capture.context", "clipboard.capture.invalidate",
  "clipboard.capture.stop", "clipboard.prompt.copy"] as const;
const STATES = ["DISABLED", "SUSPENDED", "WAITING", "VALIDATING", "COMMITTING"] as const;
type Status = typeof STATES[number];
type Request = (op: string, args: Record<string, unknown>) => Promise<unknown>;
type Lease = { session_id: string; epoch: string; lease_id: string };
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const PROVIDER = /^[a-z0-9_-]{1,32}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseCaptureEvent(raw: unknown, lease: Lease) {
  if (!isRecord(raw) || raw.v !== 1 || raw.session_id !== lease.session_id ||
      raw.epoch !== lease.epoch || raw.lease_id !== lease.lease_id) return null;
  const keys = Object.keys(raw).length;
  if (raw.event === "clipboard.capture.probe" && keys === 6 &&
      typeof raw.probe_id === "number" && Number.isSafeInteger(raw.probe_id) && raw.probe_id > 0) {
    return { type: "probe" as const, id: raw.probe_id };
  }
  if (raw.event === "clipboard.capture.state" && keys === 7 &&
      STATES.includes(raw.state as Status) &&
      (raw.provider_id === null || typeof raw.provider_id === "string" && PROVIDER.test(raw.provider_id))) {
    return { type: "state" as const, state: raw.state as Status, provider: raw.provider_id };
  }
  if (raw.event === "clipboard.response.committed" && keys === 6 && isResponseReceipt(raw.receipt) &&
      raw.receipt.task.session_id === lease.session_id && raw.receipt.response.source_type === "clipboard_auto") {
    return { type: "committed" as const, receipt: raw.receipt };
  }
  return null;
}

export class ClipboardController {
  private lease?: Lease;
  private bridge?: NativeBridge;
  private panel?: chrome.runtime.Port;
  private generation = 0;
  private probe = 0;
  private hold = 0;
  private delivered = new Set<string>();

  constructor(private readonly request: Request,
              private readonly committed: (receipt: ResponseReceipt) => Promise<void>) {}

  connect(panel: chrome.runtime.Port): void {
    if (!SYNTHETIC_CLIPBOARD || panel.name !== "clipboard-control" ||
        panel.sender?.id !== chrome.runtime.id || panel.sender.url !== chrome.runtime.getURL("sidepanel.html")) return;
    panel.onMessage.addListener((message: unknown) => {
      if (!isRecord(message)) return;
      if (message.kind === "disable" && this.panel === panel) this.stop();
      if (message.kind === "enable" && typeof message.sessionId === "string" && UUID.test(message.sessionId)) {
        void this.start(panel, message.sessionId);
      }
    });
    panel.onDisconnect.addListener(() => { if (panel === this.panel) this.stop(); });
  }

  enabled(sessionId: unknown): boolean {
    return SYNTHETIC_CLIPBOARD && this.lease !== undefined && this.lease.session_id === sessionId;
  }

  private async start(panel: chrome.runtime.Port, sessionId: string): Promise<void> {
    this.stop();
    this.panel = panel;
    const epoch = crypto.randomUUID();
    this.generation = this.probe = this.hold = 0;
    this.delivered.clear();
    const bridge = new NativeBridge(chrome.runtime, 2000, 16, {
      required: OPERATIONS, event: (raw) => { if (this.bridge === bridge) void this.event(raw); },
      disconnected: () => { if (this.bridge === bridge) this.stop(); },
    });
    this.bridge = bridge;
    let reply: unknown;
    try {
      reply = await bridge.request("clipboard.capture.start", { session_id: sessionId, epoch });
    } catch {
      if (this.bridge === bridge) this.stop();
      return;
    }
    if (this.bridge !== bridge) return;
    if (!isRecord(reply) || reply.session_id !== sessionId || reply.epoch !== epoch ||
        typeof reply.lease_id !== "string" || !/^[a-f0-9]{32}$/.test(reply.lease_id)) {
      this.stop();
      return;
    }
    this.lease = { session_id: sessionId, epoch, lease_id: reply.lease_id };
    this.status("SUSPENDED", null);
  }

  stop(): void {
    const bridge = this.bridge;
    this.lease = this.bridge = undefined;
    bridge?.disconnect();
    this.status("DISABLED", null);
    this.panel = undefined;
  }

  async invalidate(): Promise<void> {
    this.generation += 1;
    const lease = this.lease;
    if (!lease) return;
    try {
      await this.bridge?.request("clipboard.capture.invalidate", {
        epoch: lease.epoch, lease_id: lease.lease_id, generation: this.generation,
      });
    } catch {
      if (this.lease === lease) this.stop();
    }
  }

  async suspended<T>(operation: () => Promise<T>): Promise<T> {
    const lease = this.lease;
    if (!lease) return operation();
    this.hold += 1;
    await this.invalidate();
    try {
      return await operation();
    } finally {
      if (this.lease === lease) {
        this.hold -= 1;
        await this.invalidate();
      }
    }
  }

  private status(state: Status, provider: string | null): void {
    try {
      this.panel?.postMessage({ kind: "clipboard.status", state, provider });
    } catch {
      // The panel disconnect callback owns revocation.
    }
  }

  private async event(raw: unknown): Promise<void> {
    const lease = this.lease;
    if (!lease) return;
    const event = parseCaptureEvent(raw, lease);
    if (!event) return;
    if (event.type === "state") {
      if (event.state === "DISABLED") this.stop();
      else this.status(event.state, event.provider);
    } else if (event.type === "committed") {
      const key = `${event.receipt.response.result_id}:${event.receipt.response.version}`;
      if (this.delivered.has(key)) return;
      this.delivered.add(key);
      await this.suspended(() => this.committed(event.receipt)).catch(() => undefined);
    } else if (event.id > this.probe) {
      this.probe = event.id;
      const generation = this.generation;
      let context = null;
      try {
        context = this.hold ? null : await this.snapshot(lease.session_id);
      } catch {
        // A failed probe never qualifies a clipboard event.
      }
      if (this.lease !== lease || this.probe !== event.id) return;
      try {
        await this.bridge?.request("clipboard.capture.context", {
          epoch: lease.epoch, lease_id: lease.lease_id, probe_id: event.id, generation: this.generation,
          context: generation === this.generation && !this.hold ? context : null,
        });
      } catch {
        if (this.lease === lease) this.stop();
      }
    }
  }

  private async snapshot(session_id: string) {
    const window = await chrome.windows.getLastFocused();
    if (!window.focused || window.type !== "normal" || window.id === undefined) return null;
    const [active] = await chrome.tabs.query({ windowId: window.id, active: true });
    if (active?.id === undefined || active.incognito || active.pendingUrl) return null;
    const [session, tasks] = await Promise.all([
      this.request("session.get", { session_id }), this.request("task.list", { session_id }),
    ]);
    if (!isResearchSession(session) || !isTaskListResult(tasks) || session.status !== "ACTIVE") return null;
    const candidates = tasks.items.filter((task) => task.session_id === session_id && task.phase === session.phase &&
      ["PROMPT_READY", "AWAITING_USER"].includes(task.status) && task.provider_id !== null);
    const keys = candidates.map((task) => bindingKey(session_id, task.provider_id, task.task_id));
    const bindings = await chrome.storage.session.get(keys);
    const matches = candidates.filter((_, index) => {
      const binding: unknown = bindings[keys[index]];
      return isRecord(binding) && binding.tabId === active.id;
    });
    if (matches.length !== 1 || !matches[0].provider_id) return null;
    const task = matches[0];
    const url = chrome.runtime.getURL(`synthetic-copy.html#${task.provider_id}`);
    if (active.url !== url) return null;
    const latest = await chrome.windows.getLastFocused();
    if (!latest.focused || latest.id !== window.id) return null;
    const [confirmed] = await chrome.tabs.query({ windowId: window.id, active: true });
    if (confirmed?.id !== active.id || confirmed.url !== url || confirmed.pendingUrl) return null;
    return { task_id: task.task_id, provider_id: task.provider_id, window_id: latest.id, tab_id: confirmed.id,
      revision: session.revision, fixture_url: url };
  }
}
