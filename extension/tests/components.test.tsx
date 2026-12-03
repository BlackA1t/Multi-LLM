import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { ConnectionHelp, CreateSessionForm, SessionOverview, TaskList } from "../src/ui/shared/components";
import type { ResearchSession, ResearchTask, ResponseMetadata } from "../src/native/contracts";

const session: ResearchSession = {
  session_id: "123e4567-e89b-42d3-a456-426614174000",
  question: "<img src=x onerror=alert('unsafe')>",
  title: "Безопасный рендер",
  perplexity_prompt: null,
  intake_version: 1,
  phase: "DRAFT",
  status: "ACTIVE",
  revision: 0,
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

const taskTools = (onImport = vi.fn().mockResolvedValue(undefined)) => ({
  responses: [] as ResponseMetadata[], busy: false,
  onLoadPrompt: vi.fn().mockResolvedValue({ text: "stored prompt", version: 1, sha256: "a".repeat(64) }),
  onCopyPrompt: vi.fn().mockResolvedValue(undefined),
  onAwaiting: vi.fn().mockResolvedValue(undefined),
  onImport,
  onLoadResponse: vi.fn().mockResolvedValue("stored response"),
  onUnavailable: vi.fn().mockResolvedValue(undefined),
  onSkip: vi.fn().mockResolvedValue(undefined),
  onRestore: vi.fn().mockResolvedValue(undefined),
  onReassign: vi.fn().mockResolvedValue(undefined),
  onPrepareS1: vi.fn().mockResolvedValue(undefined),
  onLoadS1Package: vi.fn().mockRejectedValue(new Error("not used")),
  onCopyS1Part: vi.fn().mockResolvedValue(undefined),
  onLoadS1Part: vi.fn().mockResolvedValue("stored S1 part"),
  onPrepareReviewers: vi.fn().mockResolvedValue(undefined),
  onLoadReviewerPackages: vi.fn().mockResolvedValue([]),
  onCopyReviewerPart: vi.fn().mockResolvedValue(undefined),
  onLoadReviewerPart: vi.fn().mockResolvedValue("stored reviewer part"),
  onPrepareS2: vi.fn().mockResolvedValue(undefined),
  onLoadS2Package: vi.fn().mockRejectedValue(new Error("not used")),
  onCopyS2Part: vi.fn().mockResolvedValue(undefined),
  onLoadS2Part: vi.fn().mockResolvedValue("stored S2 part"),
});

describe("UI safety and feedback", () => {
  function clipboard(user: ReturnType<typeof userEvent.setup>, value: string, permission = true) {
    const request = vi.fn().mockResolvedValue(permission);
    Object.defineProperty(chrome, "permissions", { configurable: true, value: { request } });
    const read = vi.fn().mockResolvedValue(value);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText: read } });
    return { request, read, user };
  }

  it("reads only after the click and imports exact Unicode Markdown without a dialog", async () => {
    const text = "  ## Ответ 🚀\n\n**текст**  ";
    const { user, request, read } = clipboard(userEvent.setup(), text);
    const tools = taskTools();
    render(<TaskList tasks={[task]} phase="R0" tools={tools} />);
    expect(read).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Импорт ответа" }));
    expect(request).toHaveBeenCalledWith({ permissions: ["clipboardRead"] });
    expect(tools.onImport).toHaveBeenCalledExactlyOnceWith(task, text, "create", undefined, "", "clipboard_manual");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("Ответ сохранён.")).toBeVisible();
  });

  it.each(["empty", "denied", "unavailable"])("offers manual import when clipboard is %s", async (failure) => {
    const { user, read } = clipboard(userEvent.setup(), " ", failure !== "denied");
    if (failure === "unavailable") read.mockRejectedValue(new Error("not available"));
    const tools = taskTools();
    render(<TaskList tasks={[task]} phase="R0" tools={tools} />);
    await user.click(screen.getByRole("button", { name: "Импорт ответа" }));
    if (failure === "denied") expect(read).not.toHaveBeenCalled();
    expect(tools.onImport).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("Вставить вручную");
    await user.click(screen.getByRole("button", { name: "Вставить вручную" }));
    expect(screen.getByRole("dialog")).toBeVisible();
  });

  it("keeps the clipboard response for retry and locks out repeated clicks", async () => {
    const { user, read } = clipboard(userEvent.setup(), "Синтетический ответ");
    let reject!: (error: Error) => void;
    const tools = taskTools(vi.fn(() => new Promise((_resolve, fail) => { reject = fail; })));
    render(<TaskList tasks={[task]} phase="R0" tools={tools} />);
    await user.click(screen.getByRole("button", { name: "Импорт ответа" }));
    const busy = screen.getByRole("button", { name: "Импорт…" });
    expect(busy).toBeDisabled();
    fireEvent.click(busy);
    expect(read).toHaveBeenCalledOnce();
    expect(tools.onImport).toHaveBeenCalledOnce();
    reject(new Error("synthetic transport error"));
    await screen.findByRole("dialog");
    expect(screen.getByLabelText("Текст из официального веб-чата")).toHaveValue("Синтетический ответ");
  });

  it("skips and restores without a modal and reports skipped progress", async () => {
    const user = userEvent.setup();
    const tools = taskTools();
    const { rerender } = render(<TaskList tasks={[task]} phase="R0" tools={tools} />);
    await user.click(screen.getByRole("button", { name: "Пропустить" }));
    expect(tools.onSkip).toHaveBeenCalledWith(task.task_id, "Пропущено пользователем");
    expect(screen.queryByRole("dialog")).toBeNull();
    rerender(<TaskList tasks={[{ ...task, status: "SKIPPED_WITH_REASON" }]} phase="R0" tools={tools} />);
    expect(screen.getByText(/Обработано: 1\/8.*Пропущено: 1/)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Восстановить задание" }));
    expect(tools.onRestore).toHaveBeenCalledWith(task.task_id);
  });
  it("renders expanded research text as text rather than HTML", async () => {
    const user = userEvent.setup();
    const { container } = render(<SessionOverview session={session} tasks={[]} syncing={false} />);
    await user.click(screen.getByRole("button", { name: "Показать тексты" }));
    expect(screen.getByText(session.question)).toBeVisible();
    expect(container.querySelector("img")).toBeNull();
  });

  it("keeps question fields when creation has no ACK", async () => {
    const user = userEvent.setup();
    const create = vi.fn().mockRejectedValue(new Error("disconnected"));
    render(<CreateSessionForm onCreate={create} disabled={false} />);
    const question = screen.getByLabelText("Основной промпт для восьми R0");
    await user.type(question, "Синтетический вопрос");
    await user.click(screen.getByRole("button", { name: /Создать и начать/ }));
    expect(question).toHaveValue("Синтетический вопрос");
  });

  it("shows actionable host registration guidance", () => {
    render(<ConnectionHelp state="HOST_NOT_REGISTERED" onReconnect={vi.fn()} busy={false} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Python Host не подключён");
    expect(screen.getByRole("button", { name: "Повторить подключение" })).toBeEnabled();
  });

  it("requires a non-empty question", () => {
    const create = vi.fn();
    render(<CreateSessionForm onCreate={create} disabled={false} />);
    const submit = screen.getByRole("button", { name: /Создать и начать/ });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Основной промпт для восьми R0"), { target: { value: " " } });
    expect(submit).toBeDisabled();
  });

  it("imports a response with one confirmation and closes after backend ACK", async () => {
    const user = userEvent.setup();
    const onImport = vi.fn().mockResolvedValue(undefined);
    render(<TaskList tasks={[task]} phase="R0" tools={taskTools(onImport)} />);
    await user.click(screen.getByRole("button", { name: "Вставить вручную" }));
    const textarea = screen.getByLabelText("Текст из официального веб-чата");
    await user.type(textarea, "Синтетический ответ");
    expect(onImport).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toHaveTextContent("Gemini");
    expect(screen.getByRole("dialog")).toHaveTextContent("web_manual");
    expect(screen.queryByRole("button", { name: /проверке|подтвердить/i })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Импортировать" }));
    expect(onImport).toHaveBeenCalledOnce();
    expect(onImport).toHaveBeenCalledWith(task, "Синтетический ответ", "create", undefined, "");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByText("Ответ сохранён.")).toBeVisible();
  });

  it("blocks an empty manual response", async () => {
    const user = userEvent.setup();
    const onImport = vi.fn();
    render(<TaskList tasks={[task]} phase="R0" tools={taskTools(onImport)} />);
    await user.click(screen.getByRole("button", { name: "Вставить вручную" }));
    expect(screen.getByRole("button", { name: "Импортировать" })).toBeDisabled();
    expect(onImport).not.toHaveBeenCalled();
  });

  it("keeps pasted text after a failed import", async () => {
    const user = userEvent.setup();
    const onImport = vi.fn().mockRejectedValue(new Error("synthetic failure"));
    render(<TaskList tasks={[task]} phase="R0" tools={taskTools(onImport)} />);
    await user.click(screen.getByRole("button", { name: "Вставить вручную" }));
    const textarea = screen.getByLabelText("Текст из официального веб-чата");
    await user.type(textarea, "Ответ, который нельзя потерять");
    await user.click(screen.getByRole("button", { name: "Импортировать" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Текст оставлен в форме");
    expect(textarea).toHaveValue("Ответ, который нельзя потерять");
    expect(screen.getByRole("dialog")).toBeVisible();
  });

  it("blocks duplicate submission while the backend ACK is pending", async () => {
    const user = userEvent.setup();
    let acknowledge!: () => void;
    const onImport = vi.fn(() => new Promise<void>((resolve) => { acknowledge = resolve; }));
    render(<TaskList tasks={[task]} phase="R0" tools={taskTools(onImport)} />);
    await user.click(screen.getByRole("button", { name: "Вставить вручную" }));
    await user.type(screen.getByLabelText("Текст из официального веб-чата"), "Синтетический ответ");
    const submit = screen.getByRole("button", { name: "Импортировать" });
    await user.click(submit);
    expect(screen.getByRole("button", { name: "Сохранение…" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Сохранение…" }));
    expect(onImport).toHaveBeenCalledOnce();
    acknowledge();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("saves an existing response as a new immutable revision in one step", async () => {
    const user = userEvent.setup();
    const onImport = vi.fn().mockResolvedValue(undefined);
    const tools = taskTools(onImport);
    tools.responses = [{
      result_id: "423e4567-e89b-42d3-a456-426614174000", task_id: task.task_id,
      version: 3, sha256: "a".repeat(64), size_bytes: 10, source_type: "web_manual",
      reported_model: null, created_at: session.created_at,
    }];
    render(<TaskList tasks={[{ ...task, status: "RECEIVED" }]} phase="R0" tools={tools} />);
    await user.click(screen.getByRole("button", { name: "Вставить вручную" }));
    await user.type(screen.getByLabelText("Текст из официального веб-чата"), "Исправленная версия");
    await user.click(screen.getByRole("button", { name: "Сохранить новую редакцию" }));
    expect(onImport).toHaveBeenCalledWith(expect.objectContaining({ task_id: task.task_id }), "Исправленная версия", "revise", 3, "");
    expect(screen.getByText("Новая редакция сохранена.")).toBeVisible();
  });

  it("reflects refreshed response status and R0 progress without a second confirmation", () => {
    const tools = taskTools();
    const { rerender } = render(<TaskList tasks={[task]} phase="R0" tools={tools} />);
    expect(screen.getByRole("heading", { name: "Прогресс R0: 0/8" })).toBeVisible();
    rerender(<TaskList tasks={[{ ...task, status: "RECEIVED" }]} phase="R0" tools={{ ...tools, responses: [{
      result_id: "423e4567-e89b-42d3-a456-426614174000", task_id: task.task_id,
      version: 1, sha256: "b".repeat(64), size_bytes: 20, source_type: "web_manual",
      reported_model: null, created_at: session.created_at,
    }] }} />);
    expect(screen.getByRole("heading", { name: "Прогресс R0: 1/8" })).toBeVisible();
    expect(screen.getByText("Получено")).toBeVisible();
  });

  it("keeps research prompts collapsed, exposes exact text, and supports keyboard disclosure", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const active = { ...session, phase: "R0" as const, question: "Полный R0\nбез сокращения", perplexity_prompt: "Полный поиск" };
    const { container, rerender } = render(<SessionOverview session={active} tasks={[]} syncing={false} />);
    expect(screen.getByRole("heading", { name: "Промпты исследования" })).toBeVisible();
    expect(container.querySelector(".research-prompts pre")).toBeNull();
    const disclosure = screen.getByRole("button", { name: "Показать тексты" });
    expect(disclosure).toHaveAttribute("aria-expanded", "false");
    await user.click(screen.getByRole("button", { name: "Копировать Основной R0" }));
    await user.click(screen.getByRole("button", { name: "Копировать Perplexity" }));
    expect(writeText.mock.calls).toEqual([[active.question], [active.perplexity_prompt]]);
    expect(disclosure).toHaveAttribute("aria-expanded", "false");
    disclosure.focus();
    await user.keyboard("{Enter}");
    expect(container.querySelector("#research-prompts-content pre")?.textContent).toBe("Полный R0\nбез сокращения");
    expect(screen.getByText("Полный поиск")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Скрыть тексты" }));
    rerender(<SessionOverview session={{ ...active, phase: "S1" }} tasks={[]} syncing={false} />);
    expect(screen.getByRole("button", { name: "Показать тексты" })).toHaveAttribute("aria-expanded", "false");
  });

  it("omits the Perplexity row when no search prompt exists", () => {
    render(<SessionOverview session={{ ...session, phase: "R0" }} tasks={[]} syncing={false} />);
    expect(screen.getByText("Основной R0")).toBeVisible();
    expect(screen.queryByText("Perplexity")).not.toBeInTheDocument();
  });

  it("shows numbered S1 package parts and copy progress", async () => {
    const user = userEvent.setup();
    const s1Task: ResearchTask = {
      ...task, phase: "S1", kind: "S1_SYNTHESIS", provider_id: "chatgpt",
      role: "s1_synthesizer",
    };
    const tools = taskTools();
    tools.onLoadS1Package.mockResolvedValue({
      package_id: "423e4567-e89b-42d3-a456-426614174000",
      session_id: session.session_id,
      task_id: s1Task.task_id,
      template_version: 1,
      input_fingerprint: "a".repeat(64),
      package_sha256: "b".repeat(64),
      total_bytes: 900_000,
      part_count: 2,
      r0_complete: true,
      stale: false,
      inputs: [],
      parts: [
        { part_index: 0, prompt_id: "p0", size_bytes: 500_000, sha256: "c".repeat(64) },
        { part_index: 1, prompt_id: "p1", size_bytes: 400_000, sha256: "d".repeat(64) },
      ],
      created_at: session.created_at,
    });
    render(<TaskList tasks={[s1Task]} phase="S1" tools={tools} />);
    await user.click(screen.getByRole("button", { name: "Показать пакет S1" }));
    expect(screen.getByText("Скопировано частей: 0/2")).toBeVisible();
    expect(screen.getByText(/Часть 1\/2/)).toBeVisible();
    const copyButtons = screen.getAllByRole("button", { name: "Копировать" });
    await user.click(copyButtons[0]);
    expect(tools.onCopyS1Part).toHaveBeenCalledWith("423e4567-e89b-42d3-a456-426614174000", 0);
    expect(screen.getByText("Скопировано частей: 1/2")).toBeVisible();
  });

  it("shows independent reviewer progress and sequential package copy", async () => {
    const user = userEvent.setup();
    const reviewer: ResearchTask = {
      ...task, phase: "S1_REVIEW", kind: "S1_REVIEW", provider_id: "deepseek",
      role: "s1_reviewer",
    };
    const tools = taskTools();
    tools.onLoadReviewerPackages.mockResolvedValue([{
      package_id: "523e4567-e89b-42d3-a456-426614174000",
      session_id: session.session_id,
      task_id: reviewer.task_id,
      provider_id: "deepseek",
      template_version: 1,
      s1_result_id: "623e4567-e89b-42d3-a456-426614174000",
      s1_result_version: 1,
      s1_package_id: "723e4567-e89b-42d3-a456-426614174000",
      s1_package_fingerprint: "a".repeat(64),
      input_fingerprint: "b".repeat(64),
      package_sha256: "c".repeat(64),
      total_bytes: 800_000,
      part_count: 2,
      r0_complete: true,
      stale: false,
      inputs: [],
      parts: [
        { part_index: 0, prompt_id: "r0", size_bytes: 500_000, sha256: "d".repeat(64) },
        { part_index: 1, prompt_id: "r1", size_bytes: 300_000, sha256: "e".repeat(64) },
      ],
      created_at: session.created_at,
    }]);
    render(<TaskList tasks={[reviewer]} phase="S1_REVIEW" tools={tools} />);
    expect(screen.getByText("Независимая проверка S1: 0/3")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Показать пакеты" }));
    expect(screen.getByText("Скопировано частей: 0/2")).toBeVisible();
    await user.click(screen.getAllByRole("button", { name: "Копировать" })[0]);
    expect(tools.onCopyReviewerPart).toHaveBeenCalledWith(
      "523e4567-e89b-42d3-a456-426614174000", 0,
    );
    expect(screen.getByText("Скопировано частей: 1/2")).toBeVisible();
  });

  it("shows zero current reviews immediately when completed reviewer tasks are stale", () => {
    const staleTasks: ResearchTask[] = ["deepseek", "grok", "gemini"].map((providerId, index) => ({
      ...task,
      task_id: `${index + 7}23e4567-e89b-42d3-a456-426614174000`,
      phase: "S1_REVIEW",
      kind: "S1_REVIEW",
      provider_id: providerId,
      role: "s1_reviewer",
      ordinal: index,
      status: "STALE",
    }));
    const tools = taskTools();
    tools.responses = staleTasks.map((item, index) => ({
      result_id: `${index + 1}23e4567-e89b-42d3-a456-426614174999`,
      task_id: item.task_id,
      version: 1,
      source_type: "web_manual",
      reported_model: item.provider_id,
      size_bytes: 20,
      sha256: "f".repeat(64),
      created_at: session.created_at,
    }));
    render(<TaskList tasks={staleTasks} phase="S1_REVIEW" tools={tools} />);
    expect(screen.getByText("Независимая проверка S1: 0/3")).toBeVisible();
    expect(screen.queryByText("Независимая проверка S1: 3/3")).not.toBeInTheDocument();
  });

  it("shows S2 provenance, context warning, and sequential copy progress", async () => {
    const user = userEvent.setup();
    const s2Task: ResearchTask = {
      ...task, phase: "S2", kind: "S2_SYNTHESIS", provider_id: "chatgpt",
      role: "s2_finalizer",
    };
    const tools = taskTools();
    tools.onLoadS2Package.mockResolvedValue({
      package_id: "823e4567-e89b-42d3-a456-426614174000",
      session_id: session.session_id,
      task_id: s2Task.task_id,
      template_version: 1,
      s1_result_id: "923e4567-e89b-42d3-a456-426614174000",
      s1_result_version: 2,
      s1_package_id: "a23e4567-e89b-42d3-a456-426614174000",
      input_fingerprint: "a".repeat(64),
      package_sha256: "b".repeat(64),
      total_bytes: 5_000_000,
      part_count: 2,
      r0_complete: false,
      stale: false,
      context_warning: true,
      reviews: [{ ordinal: 0, provider_id: "deepseek", task_id: "review", result_id: "result",
        result_version: 1, sha256: "c".repeat(64), reviewer_package_id: "package" }], inputs: [],
      parts: [
        { part_index: 0, prompt_id: "s20", size_bytes: 500_000, sha256: "c".repeat(64) },
        { part_index: 1, prompt_id: "s21", size_bytes: 400_000, sha256: "d".repeat(64) },
      ],
      created_at: session.created_at,
    });
    render(<TaskList tasks={[s2Task]} phase="S2" tools={tools} />);
    await user.click(screen.getByRole("button", { name: "Показать пакет S2" }));
    expect(screen.getByText(/S1 v2 · 1\/3 рецензий · Частичный R0/)).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent("деление на части не гарантирует");
    expect(screen.getByText("Скопировано частей: 0/2")).toBeVisible();
    await user.click(screen.getAllByRole("button", { name: "Копировать" })[0]);
    expect(tools.onCopyS2Part).toHaveBeenCalledWith("823e4567-e89b-42d3-a456-426614174000", 0);
    expect(screen.getByText("Скопировано частей: 1/2")).toBeVisible();
  });
});
