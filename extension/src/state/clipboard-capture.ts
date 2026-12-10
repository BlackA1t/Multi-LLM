import { NativeBridge } from "../native/bridge";
import { isResearchSession, isResponseReceipt, isTaskListResult, type ResponseReceipt } from "../native/contracts";
import { bindingKey } from "./research-tabs";
import { clipboardOrigin, matchesClipboardOrigin } from "./provider-catalog";

export const SYNTHETIC_CLIPBOARD = import.meta.env.MODE === "clipboard-synthetic";
const OPERATIONS = ["clipboard.capture.start", "clipboard.capture.context", "clipboard.capture.invalidate",
  "clipboard.capture.stop", "clipboard.prompt.copy"] as const;
const STATES = ["DISABLED", "SUSPENDED", "WAITING", "VALIDATING", "COMMITTING"] as const;
type Status = typeof STATES[number];
type Request = (op: string, args: Record<string, unknown>) => Promise<unknown>;
type Lease = { session_id: string; epoch: string; lease_id: string };
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const PROVIDER = /^[a-z0-9_-]{1,32}$/;

export async function requestClipboardOrigin(provider: string): Promise<boolean> {
  const origin = clipboardOrigin(provider);
  if (!origin) return false;
  return chrome.permissions.request({ origins: [origin + "/*"] }).catch(() => false);
}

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
  if (raw.event === "clipboard.capture.rejected" && keys === 6 &&
      typeof raw.code === "string" && /^[A-Z_]{1,48}$/.test(raw.code)) {
    return { type: "rejected" as const };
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
  private permission: string | null = null;
  private provider: string | null = null;
  private reason: "unavailable" | "rejected" | null = null;

  constructor(private readonly request: Request,
              private readonly committed: (receipt: ResponseReceipt) => Promise<void>) {}

  connect(panel: chrome.runtime.Port): void {
    if (panel.name !== "clipboard-control" ||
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
    return this.lease !== undefined && this.lease.session_id === sessionId;
  }

  private async start(panel: chrome.runtime.Port, sessionId: string): Promise<void> {
    this.stop();
    this.panel = panel;
    this.permission = this.reason = null;
    const epoch = crypto.randomUUID();
    this.generation = this.probe = this.hold = 0;
    this.delivered.clear();
    const bridge = new NativeBridge(chrome.runtime, 2000, 16, {
      required: OPERATIONS, event: (raw) => { if (this.bridge === bridge) void this.event(raw); },
      disconnected: () => { if (this.bridge === bridge) this.stop("unavailable"); },
    });
    this.bridge = bridge;
    let reply: unknown;
    try {
      reply = await bridge.request("clipboard.capture.start", { session_id: sessionId, epoch });
    } catch {
      if (this.bridge === bridge) this.stop("unavailable");
      return;
    }
    if (this.bridge !== bridge) return;
    if (!isRecord(reply) || reply.session_id !== sessionId || reply.epoch !== epoch ||
        typeof reply.lease_id !== "string" || !/^[a-f0-9]{32}$/.test(reply.lease_id)) {
      this.stop("unavailable");
      return;
    }
    this.lease = { session_id: sessionId, epoch, lease_id: reply.lease_id };
    this.status("SUSPENDED", null);
  }

  stop(reason: "unavailable" | null = null): void {
    const bridge = this.bridge;
    this.lease = this.bridge = undefined;
    bridge?.disconnect();
    this.permission = null;
    this.reason = reason;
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
      this.panel?.postMessage({ kind: "clipboard.status", state, provider,
        permission: this.permission, reason: this.reason });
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
      this.provider = event.provider;
      if (event.state === "DISABLED") this.stop();
      else this.status(event.state, event.provider);
    } else if (event.type === "rejected") {
      this.reason = "rejected";
      this.status("WAITING", this.provider);
    } else if (event.type === "committed") {
      this.reason = null;
      const key = `${event.receipt.response.result_id}:${event.receipt.response.version}`;
      if (this.delivered.has(key)) return;
      this.delivered.add(key);
      await this.suspended(() => this.committed(event.receipt)).catch(() => undefined);
    } else if (event.id > this.probe) {
      this.probe = event.id;
      const generation = this.generation;
      let snapshot = null;
      try {
        snapshot = this.hold ? null : await this.snapshot(lease.session_id);
      } catch {
        // A failed probe never qualifies a clipboard event.
      }
      if (this.lease !== lease || this.probe !== event.id) return;
      const current = generation === this.generation && !this.hold ? snapshot : null;
      const permission = current?.permission ?? null;
      if (this.permission !== permission) {
        this.permission = permission;
        this.status("SUSPENDED", permission);
      }
      try {
        await this.bridge?.request("clipboard.capture.context", {
          epoch: lease.epoch, lease_id: lease.lease_id, probe_id: event.id, generation: this.generation,
          context: current && "context" in current ? current.context : null,
        });
      } catch {
        if (this.lease === lease) this.stop();
      }
    }
  }

  private async snapshot(session_id: string) {
    const window = await chrome.windows.getLastFocused();
    if (!window.focused || window.type !== "normal" || window.id === undefined) return null;
    if (!SYNTHETIC_CLIPBOARD) {
      const windows = await chrome.windows.getAll({ windowTypes: ["normal"] });
      if (windows.length !== 1 || windows[0].id !== window.id || windows[0].incognito) return null;
    }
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
    if (matches.length !== 1) return null;
    const task = matches[0];
    const provider = task.provider_id;
    if (!provider) return null;
    const origin = clipboardOrigin(provider);
    const fixture = SYNTHETIC_CLIPBOARD ? chrome.runtime.getURL(`synthetic-copy.html#${provider}`) : null;
    if (fixture) {
      if (active.url !== fixture) return null;
    } else {
      if (!origin) return null;
      if (!await chrome.permissions.contains({ origins: [origin + "/*"] })) return { permission: provider };
      if (active.status !== "complete" || !matchesClipboardOrigin(active.url, origin)) return null;
    }
    const latest = await chrome.windows.getLastFocused();
    if (!latest.focused || latest.id !== window.id) return null;
    const [confirmed] = await chrome.tabs.query({ windowId: window.id, active: true });
    if (confirmed?.id !== active.id || confirmed.pendingUrl || confirmed.incognito || confirmed.url !== active.url) return null;
    if (!fixture && (confirmed.status !== "complete" ||
        !await chrome.permissions.contains({ origins: [origin + "/*"] }))) return null;
    return { context: { task_id: task.task_id, provider_id: provider, window_id: latest.id, tab_id: confirmed.id,
      revision: session.revision, ...(fixture ? { fixture_url: fixture } : { page_origin: origin }) } };
  }
}
