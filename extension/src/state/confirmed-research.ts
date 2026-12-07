import {
  isResearchSession, isResponseReceipt, isReviewerPrepareReceipt, isTaskListResult,
  type ResearchSession, type ResearchTask,
} from "../native/contracts";
import type { ResearchTabs } from "./research-tabs";

type Request = (op: string, args: Record<string, unknown>) => Promise<unknown>;

async function openStage(request: Request, tabs: ResearchTabs, session: ResearchSession) {
  if (session.status !== "ACTIVE") return;
  const { session_id, phase } = session;
  const result = await request("task.list", { session_id });
  if (!isTaskListResult(result)) return;
  const assignments = result.items.filter((task) => task.phase === phase
    && ["PROMPT_READY", "AWAITING_USER"].includes(task.status));
  await tabs.open(assignments, true);
}

export async function openAssignment(request: Request, tabs: ResearchTabs, sessionId: string, taskId: string) {
  const result = await request("task.list", { session_id: sessionId });
  const task = isTaskListResult(result) && result.items.find((item) => item.task_id === taskId);
  if (!task || task.session_id !== sessionId || task.status === "STALE") throw new Error("Assignment unavailable");
  await tabs.open([task], false);
}

export async function afterResearchMutation(
  request: Request, tabs: ResearchTabs, op: string, args: Record<string, unknown>, result: unknown,
): Promise<void> {
  if (op === "session.start" || op === "session.advance" || op === "review.package.prepare") {
    const receipt = op === "review.package.prepare" && isReviewerPrepareReceipt(result) ? result.session : result;
    if (!isResearchSession(receipt)) return;
    if (receipt.revision !== Number(args.expected_revision) + 1) return;
    const current = await request("session.get", { session_id: receipt.session_id });
    if (isResearchSession(current) && current.revision === receipt.revision) await openStage(request, tabs, current);
    return;
  }
  if (!["response.upload.commit", "task.skip", "session.resume"].includes(op) || typeof args.session_id !== "string") return;
  const session_id = args.session_id;
  const current = await request("session.get", { session_id });
  if (!isResearchSession(current) || current.status !== "ACTIVE" || !["R0", "S1", "S1_REVIEW"].includes(current.phase)) return;
  if (op === "response.upload.commit" && (!isResponseReceipt(result)
    || result.task.phase !== current.phase || result.session_revision !== current.revision)) return;
  if (op === "task.skip" && (typeof args.expected_revision !== "number" || current.revision !== args.expected_revision + 1)) return;
  if (op === "session.resume" && (!isResearchSession(result) || result.revision !== current.revision
    || current.revision !== Number(args.expected_revision) + 1)) return;
  const tasks = await request("task.list", { session_id });
  if (!isTaskListResult(tasks)) return;
  const phaseTasks = tasks.items.filter((task) => task.phase === current.phase && task.status !== "STALE");
  // Give an explicitly enabled search a chance to finish. The manual fallback retains the Host gate.
  if (!phaseTasks.some((task) => task.status === "RECEIVED")
    || phaseTasks.some((task) => !settled(task))) return;
  const advanced = await request("session.advance", {
    session_id, expected_revision: current.revision,
    idempotency_key: `auto-advance:${session_id}:${current.revision}`,
  });
  if (isResearchSession(advanced)) await openStage(request, tabs, advanced);
}

function settled(task: ResearchTask): boolean {
  return task.status === "RECEIVED" || task.status === "SKIPPED_WITH_REASON";
}
