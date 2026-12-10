import type { ResearchTask } from "../native/contracts";
import { providerById } from "./provider-catalog";

type Binding = { tabId: number };

export function bindingKey(sessionId: string, providerId: string | null, taskId: string) {
  return `research-tabs:${sessionId}:binding:${providerId === "chatgpt" ? providerId : taskId}`;
}

export class ResearchTabs {
  private queue = Promise.resolve();

  constructor(private readonly fixtureUrl?: (providerId: string) => string) {}

  open(tasks: ResearchTask[], automatic: boolean): Promise<void> {
    const operation = this.queue.then(async () => {
      for (const task of tasks) {
        const opening = this.openTask(task, automatic);
        if (automatic) await opening.catch(() => undefined);
        else await opening;
      }
    });
    this.queue = operation.catch(() => undefined);
    return operation;
  }

  private async openTask(task: ResearchTask, automatic: boolean): Promise<void> {
    const provider = providerById(task.provider_id);
    if (!provider) throw new Error("Unknown provider");
    const sessionKey = `research-tabs:${task.session_id}`;
    const deliveryKey = `${sessionKey}:opened:${task.task_id}`;
    // ChatGPT assignments share a browser tab across R0, S1 and S2.
    const key = bindingKey(task.session_id, provider.id, task.task_id);
    const url = this.fixtureUrl?.(provider.id) ?? provider.officialUrl;
    const storage = chrome.storage.session;
    const saved = await storage.get([key, deliveryKey]);
    if (automatic && saved[deliveryKey]) return;
    const binding = saved[key] as Binding | undefined;
    const existing = binding ? await chrome.tabs.get(binding.tabId).catch(() => undefined) : undefined;
    if (existing?.id !== undefined && (!this.fixtureUrl || existing.url === url)) {
      if (automatic) await storage.set({ [deliveryKey]: true });
      else {
        await chrome.tabs.update(existing.id, { active: true });
        await chrome.windows.update(existing.windowId, { focused: true });
      }
      return;
    }

    // Record the automatic attempt before the external side effect. A manual click can recover
    // after an interrupted creation without a replay automatically spawning another tab.
    if (automatic) await storage.set({ [deliveryKey]: true });
    const tab = await chrome.tabs.create({ url, active: !automatic });
    if (tab.id === undefined) throw new Error("Chrome did not return a tab ID");
    await storage.set({ [key]: { tabId: tab.id } satisfies Binding });
    await this.group(task, tab.id, tab.windowId).catch(() => undefined);
  }

  private async group(task: ResearchTask, tabId: number, windowId: number): Promise<void> {
    const phase = task.provider_id === "chatgpt" ? "R0" : task.phase;
    const key = `research-tabs:${task.session_id}:group:${windowId}:${phase}`;
    const storage = chrome.storage.session;
    const storedId = (await storage.get(key))[key] as number | undefined;
    const existing = storedId === undefined ? undefined : await chrome.tabGroups.get(storedId).catch(() => undefined);
    if (existing?.windowId === windowId) {
      await chrome.tabs.group({ tabIds: tabId, groupId: existing.id });
      return;
    }
    const groupId = await chrome.tabs.group({ tabIds: tabId, createProperties: { windowId } });
    await storage.set({ [key]: groupId });
    await chrome.tabGroups.update(groupId, {
      title: `Multi-LLM ${task.session_id.slice(0, 8)} · ${phase}`,
    });
  }
}
