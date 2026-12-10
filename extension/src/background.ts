import { BridgeFailure, NativeBridge } from "./native/bridge";
import { isResearchSession, isReviewerPackageList, isUiMessage, type BridgeReply, type UiMessage } from "./native/contracts";
import { ClipboardController, SYNTHETIC_CLIPBOARD } from "./state/clipboard-capture";
import { afterResearchMutation, openAssignment } from "./state/confirmed-research";
import { ResearchTabs } from "./state/research-tabs";

const bridge = new NativeBridge();
const tabs = new ResearchTabs(SYNTHETIC_CLIPBOARD
  ? (provider) => chrome.runtime.getURL(`synthetic-copy.html#${provider}`) : undefined);
const request = bridge.request.bind(bridge);
const clipboard = new ClipboardController(request, async (receipt) => {
  const sessionId = receipt.task.session_id;
  await afterResearchMutation(request, tabs, "response.upload.commit", { session_id: sessionId }, receipt).catch(() => undefined);
  void chrome.runtime.sendMessage({ kind: "session.changed", sessionId }).catch(() => undefined);
});
chrome.runtime.onConnect?.addListener((port) => clipboard.connect(port));
chrome.tabs.onActivated?.addListener(() => { void clipboard.invalidate(); });
chrome.tabs.onRemoved?.addListener(() => { void clipboard.invalidate(); });
chrome.tabs.onUpdated?.addListener((_, change) => {
  if (change.status === "loading" || change.url) void clipboard.invalidate();
});
chrome.windows?.onFocusChanged?.addListener(() => { void clipboard.invalidate(); });
chrome.permissions?.onAdded.addListener(() => { void clipboard.invalidate(); });
chrome.permissions?.onRemoved.addListener(() => { void clipboard.invalidate(); });
const MUTATIONS = new Set([
  "session.create", "session.update_intake", "session.start", "session.pause", "session.resume", "session.advance",
  "s1.package.prepare", "review.package.prepare", "s2.package.prepare",
  "task.mark_awaiting", "response.upload.commit", "response.cancel", "task.skip", "task.restore",
]);

chrome.runtime.onInstalled.addListener(() => {
  if (chrome.sidePanel?.setPanelBehavior) {
    void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => undefined);
  }
});

function trustedSender(sender: chrome.runtime.MessageSender): boolean {
  if (sender.id !== chrome.runtime.id || !sender.url) return false;
  return sender.url.startsWith(`chrome-extension://${chrome.runtime.id}/`);
}

async function copyTransport(op: string, args: Record<string, unknown>) {
  const session_id = args.session_id;
  const session = await request("session.get", { session_id });
  if (!isResearchSession(session)) throw new BridgeFailure("BAD_REQUEST", "Исследование недоступно");
  let metadata: unknown;
  if (op === "task.prompt.copy") {
    metadata = await request("task.prompt.meta", args);
  } else if (op === "review.package.part.copy") {
    const packages = await request("review.package.list", { session_id });
    metadata = isReviewerPackageList(packages) && packages.items.find((item) => item.package_id === args.package_id);
  } else {
    metadata = await request(op === "s1.package.part.copy" ? "s1.package.get" : "s2.package.get", { session_id });
  }
  if (!metadata) throw new BridgeFailure("NOT_FOUND", "Промпт недоступен");
  await request("clipboard.prompt.copy", { ...args, expected_revision: session.revision });
  return metadata;
}

async function handleMessage(message: UiMessage): Promise<BridgeReply> {
  try {
    if (message.kind === "bridge.status") {
      return { ok: true, connectionState: bridge.connectionState };
    }
    if (message.kind === "bridge.connect") {
      clipboard.stop();
      const result = await bridge.reconnect();
      return { ok: true, result, connectionState: bridge.connectionState };
    }
    if (message.kind === "research.open_assignment") {
      await openAssignment(request, tabs, message.sessionId, message.taskId);
      return { ok: true, connectionState: bridge.connectionState };
    }
    if (message.op.startsWith("clipboard.")) throw new BridgeFailure("BAD_REQUEST", "Внутренняя операция");
    const isCopy = ["task.prompt.copy", "s1.package.part.copy", "review.package.part.copy", "s2.package.part.copy"].includes(message.op);
    const result = clipboard.enabled(message.args.session_id) && (MUTATIONS.has(message.op) || isCopy)
      ? await clipboard.suspended(() => isCopy ? copyTransport(message.op, message.args) : request(message.op, message.args))
      : await request(message.op, message.args);
    if (MUTATIONS.has(message.op)) {
      if (message.op === "session.pause" && clipboard.enabled(message.args.session_id)) clipboard.stop();
      // The confirmed write remains successful if an optional browser effect or a follow-up transition fails.
      const after = () => afterResearchMutation(request, tabs, message.op, message.args, result);
      await (clipboard.enabled(message.args.session_id) ? clipboard.suspended(after) : after()).catch(() => undefined);
      const sessionId = typeof message.args.session_id === "string"
        ? message.args.session_id
        : typeof result === "object" && result && "session_id" in result
          ? String(result.session_id)
          : null;
      if (sessionId) {
        void chrome.runtime.sendMessage({ kind: "session.changed", sessionId }).catch(() => undefined);
      }
    }
    return { ok: true, result, connectionState: bridge.connectionState };
  } catch (error) {
    const failure = error instanceof BridgeFailure
      ? error
      : new BridgeFailure("INTERNAL_ERROR", "Внутренняя ошибка расширения");
    return {
      ok: false,
      error: { code: failure.code, message: failure.message, retryable: failure.retryable },
      connectionState: bridge.connectionState,
    };
  }
}

chrome.runtime.onMessage.addListener((raw, sender, sendResponse) => {
  if (!trustedSender(sender) || !isUiMessage(raw)) return false;
  void handleMessage(raw).then(sendResponse);
  return true;
});
