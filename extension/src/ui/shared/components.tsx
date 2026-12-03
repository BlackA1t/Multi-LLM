import { useEffect, useRef, useState, type RefObject } from "react";

import type { ConnectionState, Phase, ResearchSession, ResearchTask, ResponseMetadata, ReviewerPackageMetadata, S1PackageMetadata, S2PackageMetadata, SessionSummary } from "../../native/contracts";
import { openOfficialProvider, PROVIDERS, providerById } from "../../state/provider-catalog";
import { UiBridgeError } from "../../state/session-controller";
import { ArrowIcon, HistoryIcon, PlusIcon, RefreshIcon, StatusIcon, WorkspaceIcon } from "./icons";

const PHASES: Array<{ phase: Phase; label: string }> = [
  { phase: "R0", label: "Независимые ответы" },
  { phase: "S1", label: "Синтез S1" },
  { phase: "S1_REVIEW", label: "Независимая проверка S1" },
  { phase: "S2", label: "Финализация S2" },
];

const phaseLabels: Record<Phase, string> = {
  DRAFT: "Подготовка",
  R0: "Независимые ответы R0",
  S1: "ChatGPT S1",
  S1_REVIEW: "Независимая проверка S1",
  S2: "ChatGPT S2",
  DONE: "Завершено",
};

const statusLabels: Record<string, string> = {
  ACTIVE: "Активна",
  PAUSED: "На паузе",
  BLOCKED: "Заблокирована",
  COMPLETED: "Завершена",
  COMPLETED_WITH_GAPS: "Завершена с пропусками",
  CANCELLED: "Отменена",
  PENDING: "Ожидает",
  PROMPT_READY: "Готово задание",
  AWAITING_USER: "Ожидает пользователя",
  RECEIVED: "Получено",
  UNAVAILABLE: "Недоступно",
  SKIPPED_WITH_REASON: "Пропущено с причиной",
  STALE: "Устарело",
  FAILED: "Ошибка",
};

function useDialogFocus(onClose: () => void): RefObject<HTMLElement | null> {
  const ref = useRef<HTMLElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    ref.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeRef.current();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      previous?.focus({ preventScroll: true });
    };
  }, []);
  return ref;
}

export function AppHeader({ connection, onReconnect, busy }: {
  connection: ConnectionState;
  onReconnect: () => void;
  busy: boolean;
}) {
  const connected = connection === "CONNECTED";
  const connecting = connection === "CONNECTING";
  const label = connected ? "Python подключён" : connecting ? "Подключение…" : "Python не подключён";
  const openWorkspace = () => chrome.tabs.create({ url: chrome.runtime.getURL("workspace.html") });
  return <header className="app-header">
    <div>
      <p className="eyebrow">Deep research workspace</p>
      <h1>Multi-LLM</h1>
    </div>
    <div className="header-actions">
      <button className="connection-pill" type="button" onClick={onReconnect} disabled={busy || connecting} aria-label={`${label}. Переподключить`}>
        <StatusIcon state={connected ? "ok" : connecting ? "warn" : "error"} />
        <span>{label}</span>
      </button>
      <button className="icon-button" type="button" onClick={openWorkspace} aria-label="Открыть полный Workspace" title="Открыть Workspace">
        <WorkspaceIcon />
      </button>
    </div>
  </header>;
}

export function PrimaryNav({ view, hasSession, onNew, onHistory, onSession }: {
  view: string;
  hasSession: boolean;
  onNew: () => void;
  onHistory: () => void;
  onSession: () => void;
}) {
  return <nav className="primary-nav" aria-label="Разделы">
    <button type="button" className={view === "new" ? "active" : ""} onClick={onNew}><PlusIcon />Новая</button>
    <button type="button" className={view === "history" ? "active" : ""} onClick={onHistory}><HistoryIcon />История</button>
    {hasSession && <button type="button" className={view === "session" ? "active" : ""} onClick={onSession}><WorkspaceIcon />Сессия</button>}
  </nav>;
}

export function ConnectionHelp({ state, onReconnect, busy }: {
  state: ConnectionState;
  onReconnect: () => void;
  busy: boolean;
}) {
  if (state === "CONNECTED" || state === "CONNECTING") return null;
  const unsupported = state === "UNSUPPORTED_VERSION";
  return <section className="notice error-notice" role="alert">
    <StatusIcon state="error" />
    <div>
      <strong>{unsupported ? "Версия Python Host не поддерживается" : "Python Host не подключён"}</strong>
      <p>{unsupported
        ? "Обновите Multi-LLM до совместимой версии протокола."
        : "Соберите расширение, зарегистрируйте Native Host с фактическим ID расширения и повторите подключение."}</p>
      <button type="button" className="secondary-button" onClick={onReconnect} disabled={busy}>Повторить подключение</button>
    </div>
  </section>;
}

export function CreateSessionForm({ onCreate, disabled }: {
  onCreate: (question: string, title?: string, perplexityPrompt?: string, startNow?: boolean) => Promise<void>;
  disabled: boolean;
}) {
  const [title, setTitle] = useState("");
  const [question, setQuestion] = useState("");
  const [perplexityPrompt, setPerplexityPrompt] = useState("");
  const [formError, setFormError] = useState("");
  const submit = async (startNow: boolean) => {
    if (!question.trim()) {
      setFormError("Вставьте основной исследовательский промпт");
      return;
    }
    setFormError("");
    try {
      await onCreate(question, title.trim() || undefined, perplexityPrompt.trim() ? perplexityPrompt : undefined, startNow);
      setTitle("");
      setQuestion("");
      setPerplexityPrompt("");
    } catch {
      // Fields intentionally remain until a confirmed ACK.
    }
  };
  return <section className="panel-card create-card">
    <div className="section-heading">
      <p className="eyebrow">Новая сессия</p>
      <h2>Сформулируйте исследование</h2>
      <p>Сессия появится в истории только после подтверждения Python Host.</p>
    </div>
    <form onSubmit={(event) => { event.preventDefault(); void submit(true); }} noValidate>
      <label htmlFor="research-title">Название <span className="optional">необязательно</span></label>
      <input id="research-title" value={title} onChange={(event) => setTitle(event.target.value)} maxLength={200} disabled={disabled} />
      <label htmlFor="research-question">Основной промпт для восьми R0</label>
      <textarea id="research-question" value={question} onChange={(event) => setQuestion(event.target.value)} rows={10} required disabled={disabled} aria-describedby={formError ? "question-error" : "main-prompt-help"} />
      <p id="main-prompt-help" className="field-help">Текст без изменений будет передан в восемь независимых заданий.</p>
      {formError && <p id="question-error" className="field-error" role="alert">{formError}</p>}
      <label htmlFor="perplexity-prompt">Поисковый промпт Perplexity <span className="optional">необязательно</span></label>
      <textarea id="perplexity-prompt" value={perplexityPrompt} onChange={(event) => setPerplexityPrompt(event.target.value)} rows={5} disabled={disabled} />
      <div className="dialog-actions">
        <button className="secondary-button" type="button" disabled={disabled || !question.trim()} onClick={() => void submit(false)}>Сохранить черновик</button>
        <button className="primary-button" type="submit" disabled={disabled || !question.trim()}>
          Создать и начать <ArrowIcon />
        </button>
      </div>
    </form>
  </section>;
}

export function SessionHistory({ sessions, activeId, onSelect, nextCursor, onMore, loading }: {
  sessions: SessionSummary[];
  activeId?: string;
  onSelect: (id: string) => void;
  nextCursor: number | null;
  onMore: () => void;
  loading: boolean;
}) {
  return <section className="panel-card history-card">
    <div className="section-heading">
      <p className="eyebrow">История</p>
      <h2>Исследовательские сессии</h2>
    </div>
    {sessions.length === 0 ? <div className="empty-state"><HistoryIcon /><p>Сессий пока нет.</p></div> :
      <ul className="session-list">
        {sessions.map((item) => <li key={item.session_id}>
          <button type="button" className={item.session_id === activeId ? "selected" : ""} onClick={() => onSelect(item.session_id)}>
            <span className="session-list-title">{item.title || "Исследование без названия"}</span>
            <span>{phaseLabels[item.phase]} · {statusLabels[item.status]}</span>
          </button>
        </li>)}
      </ul>}
    {nextCursor !== null && <button type="button" className="secondary-button full-width" onClick={onMore} disabled={loading}>Показать ещё</button>}
  </section>;
}

export function PhaseTimeline({ phase }: { phase: Phase }) {
  const currentIndex = phase === "DRAFT" ? -1 : phase === "DONE" ? PHASES.length : PHASES.findIndex((item) => item.phase === phase);
  return <ol className="phase-timeline" aria-label="Этапы исследования">
    {PHASES.map((item, index) => {
      const state = index < currentIndex ? "complete" : index === currentIndex ? "current" : "future";
      return <li key={item.phase} className={state} aria-current={state === "current" ? "step" : undefined}>
        <span className="step-marker" aria-hidden="true">{index + 1}</span>
        <span>{item.label}</span>
      </li>;
    })}
  </ol>;
}

export interface TaskTools {
  responses: ResponseMetadata[];
  busy: boolean;
  onLoadPrompt: (taskId: string) => Promise<{ text: string; version: number; sha256: string }>;
  onCopyPrompt: (taskId: string) => Promise<unknown>;
  onAwaiting: (taskId: string) => Promise<unknown>;
  onImport: (task: ResearchTask, text: string, mode: "create" | "revise", version?: number, model?: string, source?: "web_manual" | "clipboard_manual") => Promise<unknown>;
  onLoadResponse: (response: ResponseMetadata) => Promise<string>;
  onUnavailable: (taskId: string, reason: string) => Promise<unknown>;
  onSkip: (taskId: string, reason: string) => Promise<unknown>;
  onRestore: (taskId: string) => Promise<unknown>;
  onReassign: (taskId: string, providerId: string) => Promise<unknown>;
  onPrepareS1: () => Promise<unknown>;
  onLoadS1Package: () => Promise<S1PackageMetadata>;
  onCopyS1Part: (packageId: string, partIndex: number) => Promise<unknown>;
  onLoadS1Part: (packageId: string, partIndex: number, sizeBytes: number) => Promise<string>;
  onPrepareReviewers: () => Promise<unknown>;
  onLoadReviewerPackages: () => Promise<ReviewerPackageMetadata[]>;
  onCopyReviewerPart: (packageId: string, partIndex: number) => Promise<unknown>;
  onLoadReviewerPart: (packageId: string, partIndex: number, sizeBytes: number) => Promise<string>;
  onPrepareS2: () => Promise<unknown>;
  onLoadS2Package: () => Promise<S2PackageMetadata>;
  onCopyS2Part: (packageId: string, partIndex: number) => Promise<unknown>;
  onLoadS2Part: (packageId: string, partIndex: number, sizeBytes: number) => Promise<string>;
}

export function TaskList({ tasks, phase, tools, active = true }: { tasks: ResearchTask[]; phase: Phase; tools?: TaskTools; active?: boolean }) {
  const phaseTasks = phase === "DONE"
    ? tasks.filter((task) => task.kind === "S2_SYNTHESIS" && task.status !== "STALE")
    : tasks.filter((task) => task.phase === phase);
  const current = phase === "S1"
    ? phaseTasks.filter((task) => task.kind === "S1_SYNTHESIS")
    : phase === "S1_REVIEW"
      ? phaseTasks.filter((task) => task.kind === "S1_REVIEW" && task.status !== "STALE")
      : phase === "S2" || phase === "DONE"
        ? phaseTasks.filter((task) => task.kind === "S2_SYNTHESIS" && task.status !== "STALE")
        : phaseTasks;
  const mandatoryR0 = current.filter((task) => task.kind === "R0_RESPONSE");
  const receivedR0 = mandatoryR0.filter((task) => task.status === "RECEIVED").length;
  const [prompt, setPrompt] = useState<{ task: ResearchTask; text: string; version: number; sha256: string } | null>(null);
  const [importDraft, setImportDraft] = useState<{
    task: ResearchTask; current?: ResponseMetadata; clipboardText?: string;
  } | null>(null);
  const importLock = useRef(false);
  const [readingTask, setReadingTask] = useState<string | null>(null);
  const [viewing, setViewing] = useState<{ response: ResponseMetadata; text: string } | null>(null);
  const [actionTask, setActionTask] = useState<ResearchTask | null>(null);
  const [s1Package, setS1Package] = useState<S1PackageMetadata | null>(null);
  const [copiedParts, setCopiedParts] = useState<Set<number>>(() => new Set());
  const [s1PartView, setS1PartView] = useState<{ index: number; text: string } | null>(null);
  const [reviewPackages, setReviewPackages] = useState<ReviewerPackageMetadata[]>([]);
  const [reviewCopiedParts, setReviewCopiedParts] = useState<Record<string, Set<number>>>({});
  const [reviewPartView, setReviewPartView] = useState<{ package: ReviewerPackageMetadata; index: number; text: string } | null>(null);
  const [s2Package, setS2Package] = useState<S2PackageMetadata | null>(null);
  const [s2CopiedParts, setS2CopiedParts] = useState<Set<number>>(() => new Set());
  const [s2PartView, setS2PartView] = useState<{ index: number; text: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [localError, setLocalError] = useState("");
  const [importSuccess, setImportSuccess] = useState("");
  useEffect(() => {
    if (!importSuccess) return;
    const timeout = window.setTimeout(() => setImportSuccess(""), 4000);
    return () => window.clearTimeout(timeout);
  }, [importSuccess]);
  const saveImport: TaskTools["onImport"] = async (...args) => {
    if (!tools) return;
    await tools.onImport(...args);
    setImportSuccess(args[2] === "revise" ? "Новая редакция сохранена." : "Ответ сохранён.");
  };
  const importClipboard = async (task: ResearchTask, current?: ResponseMetadata) => {
    if (!tools || tools.busy || importLock.current) return;
    importLock.current = true;
    setReadingTask(task.task_id);
    setImportSuccess("");
    setLocalError("");
    try {
      let text: string;
      try {
        const allowed = await chrome.permissions.request({ permissions: ["clipboardRead"] });
        if (!allowed) throw new Error("Clipboard permission denied");
        text = await navigator.clipboard.readText();
      } catch {
        setLocalError("Нет доступа к буферу обмена. Выберите «Вставить вручную».");
        return;
      }
      if (!text.trim()) {
        setLocalError("В буфере обмена нет текста. Скопируйте ответ или выберите «Вставить вручную».");
        return;
      }
      if (new TextEncoder().encode(text).byteLength > MAX_RESPONSE_BYTES) {
        setLocalError("Текст превышает лимит 8 МиБ.");
        return;
      }
      try {
        await saveImport(task, text, current ? "revise" : "create", current?.version, "", "clipboard_manual");
      } catch (error) {
        if (error instanceof UiBridgeError && ["CLIPBOARD_PROMPT", "DUPLICATE_RESPONSE"].includes(error.detail.code)) {
          setLocalError(error.detail.message);
        } else {
          setLocalError("Сохранение не подтверждено. Текст оставлен в форме для повторной попытки.");
          setImportDraft({ task, current, clipboardText: text });
        }
      }
    } finally {
      importLock.current = false;
      setReadingTask(null);
    }
  };
  const importActions = (task: ResearchTask, current: ResponseMetadata | undefined, label: string, disabled = false) => <>
    <button type="button" className="primary-button compact-button" disabled={disabled || tools?.busy || readingTask !== null}
      onClick={() => void importClipboard(task, current)}>{readingTask === task.task_id ? "Импорт…" : label}</button>
    <button type="button" className="text-button" disabled={disabled || tools?.busy || readingTask !== null}
      onClick={() => { setLocalError(""); setImportSuccess(""); setImportDraft({ task, current }); }}>Вставить вручную</button>
  </>;
  const changeSkip = async (task: ResearchTask) => {
    if (!tools || tools.busy || importLock.current) return;
    setLocalError("");
    try {
      if (task.status === "SKIPPED_WITH_REASON") await tools.onRestore(task.task_id);
      else await tools.onSkip(task.task_id, "Пропущено пользователем");
    } catch { setLocalError("Не удалось изменить задание. Обновите сессию и повторите."); }
  };
  const openPrompt = async (task: ResearchTask) => {
    if (!tools) return;
    setLoading(true); setLocalError("");
    try { setPrompt({ task, ...(await tools.onLoadPrompt(task.task_id)) }); }
    catch { setLocalError("Не удалось загрузить задание. Повторите после восстановления соединения."); }
    finally { setLoading(false); }
  };
  const copyPrompt = async (task: ResearchTask) => {
    if (!tools) return;
    setLoading(true); setLocalError("");
    try { await tools.onCopyPrompt(task.task_id); }
    catch { setLocalError("Не удалось записать задание в буфер обмена Windows."); }
    finally { setLoading(false); }
  };
  const openProvider = async (task: ResearchTask) => {
    if (!tools || !task.provider_id || !providerById(task.provider_id)) return;
    openOfficialProvider(task.provider_id);
    if (task.status === "PROMPT_READY") {
      try { await tools.onAwaiting(task.task_id); } catch { /* Global error remains visible. */ }
    }
  };
  const viewResponse = async (response: ResponseMetadata) => {
    if (!tools) return;
    setLoading(true); setLocalError("");
    try { setViewing({ response, text: await tools.onLoadResponse(response) }); }
    catch { setLocalError("Не удалось проверить и загрузить сохранённый ответ."); }
    finally { setLoading(false); }
  };
  const loadS1Package = async () => {
    if (!tools) return;
    setLoading(true); setLocalError("");
    try {
      const loaded = await tools.onLoadS1Package();
      setS1Package(loaded); setCopiedParts(new Set());
    } catch { setLocalError("Не удалось загрузить манифест пакета S1."); }
    finally { setLoading(false); }
  };
  const copyS1Part = async (partIndex: number) => {
    if (!tools || !s1Package) return;
    setLoading(true); setLocalError("");
    try {
      await tools.onCopyS1Part(s1Package.package_id, partIndex);
      setCopiedParts((currentParts) => new Set(currentParts).add(partIndex));
    } catch { setLocalError("Не удалось скопировать часть пакета S1."); }
    finally { setLoading(false); }
  };
  const viewS1Part = async (partIndex: number, sizeBytes: number) => {
    if (!tools || !s1Package) return;
    setLoading(true); setLocalError("");
    try {
      setS1PartView({ index: partIndex, text: await tools.onLoadS1Part(s1Package.package_id, partIndex, sizeBytes) });
    } catch { setLocalError("Не удалось загрузить часть пакета S1."); }
    finally { setLoading(false); }
  };
  const loadReviewPackages = async () => {
    if (!tools) return;
    setLoading(true); setLocalError("");
    try { setReviewPackages(await tools.onLoadReviewerPackages()); setReviewCopiedParts({}); }
    catch { setLocalError("Не удалось загрузить пакеты независимой проверки."); }
    finally { setLoading(false); }
  };
  const prepareReviewers = async () => {
    if (!tools) return;
    setLoading(true); setLocalError("");
    try {
      await tools.onPrepareReviewers();
      setReviewPackages(await tools.onLoadReviewerPackages());
      setReviewCopiedParts({});
    } catch { setLocalError("Не удалось подготовить пакеты для текущей версии S1."); }
    finally { setLoading(false); }
  };
  const copyReviewPart = async (pkg: ReviewerPackageMetadata, partIndex: number) => {
    if (!tools) return;
    setLoading(true); setLocalError("");
    try {
      await tools.onCopyReviewerPart(pkg.package_id, partIndex);
      setReviewCopiedParts((currentParts) => ({
        ...currentParts,
        [pkg.package_id]: new Set(currentParts[pkg.package_id] ?? []).add(partIndex),
      }));
    } catch { setLocalError("Не удалось скопировать часть reviewer package."); }
    finally { setLoading(false); }
  };
  const viewReviewPart = async (pkg: ReviewerPackageMetadata, partIndex: number, sizeBytes: number) => {
    if (!tools) return;
    setLoading(true); setLocalError("");
    try {
      setReviewPartView({
        package: pkg, index: partIndex,
        text: await tools.onLoadReviewerPart(pkg.package_id, partIndex, sizeBytes),
      });
    } catch { setLocalError("Не удалось загрузить часть reviewer package."); }
    finally { setLoading(false); }
  };
  const loadS2Package = async (prepare = false) => {
    if (!tools) return;
    setLoading(true); setLocalError("");
    try {
      if (prepare) await tools.onPrepareS2();
      setS2Package(await tools.onLoadS2Package());
      setS2CopiedParts(new Set());
    } catch { setLocalError("Не удалось подготовить или загрузить актуальный пакет S2."); }
    finally { setLoading(false); }
  };
  const copyS2Part = async (partIndex: number) => {
    if (!tools || !s2Package) return;
    setLoading(true); setLocalError("");
    try {
      await tools.onCopyS2Part(s2Package.package_id, partIndex);
      setS2CopiedParts((parts) => new Set(parts).add(partIndex));
    } catch { setLocalError("Не удалось скопировать часть пакета S2."); }
    finally { setLoading(false); }
  };
  const viewS2Part = async (partIndex: number, sizeBytes: number) => {
    if (!tools || !s2Package) return;
    setLoading(true); setLocalError("");
    try { setS2PartView({ index: partIndex, text: await tools.onLoadS2Part(s2Package.package_id, partIndex, sizeBytes) }); }
    catch { setLocalError("Не удалось загрузить часть пакета S2."); }
    finally { setLoading(false); }
  };
  const receivedReviews = current.filter((task) => task.status === "RECEIVED").length;
  const progressTasks = phase === "R0" ? mandatoryR0 : current;
  const progressTotal = phase === "R0" ? 8 : 3;
  const progressReceived = phase === "R0" ? receivedR0 : receivedReviews;
  const progressSkipped = progressTasks.filter((task) => task.status === "SKIPPED_WITH_REASON").length;
  const s1Task = tasks.find((task) => task.kind === "S1_SYNTHESIS");
  const s1Response = s1Task && tools?.responses.find((item) => item.task_id === s1Task.task_id);
  return <section className="task-section">
    <div className="section-heading compact">
      <p className="eyebrow">Задания этапа</p>
      <h3>{phase === "R0" ? `Прогресс R0: ${receivedR0}/8` : phase === "S1" ? "ChatGPT Plus — первый синтез S1" : phase === "S1_REVIEW" ? `Независимая проверка S1: ${receivedReviews}/3` : phase === "S2" ? "Финализация ChatGPT S2" : phase === "DONE" ? "Итоговый отчёт S2" : current.length ? `${current.length} задач` : "Задач пока нет"}</h3>
    </div>
    {(phase === "R0" || phase === "S1_REVIEW") && <p className="action-help" role="status">
      Обработано: {progressReceived + progressSkipped}/{progressTotal} · Получено: {progressReceived} · Пропущено: {progressSkipped} · Ожидается: {progressTotal - progressReceived - progressSkipped}
    </p>}
    {phase === "S1" && !current.some((task) => task.kind === "S1_SYNTHESIS") && tools &&
      <button type="button" className="primary-button" disabled={tools.busy || loading} onClick={() => void tools.onPrepareS1()}>Подготовить пакет S1</button>}
    {phase === "S1_REVIEW" && tools && <div className="task-actions review-stage-actions">
      <button type="button" className="secondary-button" disabled={tools.busy || loading} onClick={() => void loadReviewPackages()}>{reviewPackages.length ? "Обновить пакеты" : "Показать пакеты"}</button>
      {(reviewPackages.length === 0 || reviewPackages.some((item) => item.stale)) && <button type="button" className="primary-button compact-button" disabled={tools.busy || loading} onClick={() => void prepareReviewers()}>Подготовить для текущей S1</button>}
      {s1Task && s1Response && <><button type="button" className="text-button" disabled={loading} onClick={() => void viewResponse(s1Response)}>Просмотреть S1</button>{importActions(s1Task, s1Response, "Новая редакция S1", !active)}</>}
    </div>}
    {phase === "S1_REVIEW" && reviewPackages.some((item) => item.stale) && <p className="field-error" role="alert">S1 изменилась. Старые пакеты и рецензии сохранены, но не считаются актуальной проверкой. Подготовьте новый набор 0/3.</p>}
    {current.length > 0 && <ul className="task-list">
      {current.map((task) => {
        const response = tools?.responses.find((item) => item.task_id === task.task_id);
        const skipped = task.status === "SKIPPED_WITH_REASON";
        return <li key={task.task_id} className="task-card">
          <span className="task-index">{task.ordinal + 1}</span>
          <div className="task-identity"><strong>{providerById(task.provider_id)?.label || task.provider_id || "Локальная операция"}</strong><span>{task.kind === "SEARCH_EVIDENCE" ? "Отдельный поиск · не входит в R0" : task.kind === "S1_SYNTHESIS" ? "Первый аналитический синтез" : task.role}</span></div>
          <span className={`status-badge status-${task.status.toLowerCase()}`}><span aria-hidden="true">●</span>{statusLabels[task.status]}</span>
          {tools && task.phase === "R0" && <div className="task-actions">
            <button type="button" className="text-button" disabled={loading || tools.busy} onClick={() => void openPrompt(task)}>Задание</button>
            <button type="button" className="text-button" disabled={loading || tools.busy} onClick={() => void copyPrompt(task)}>Копировать</button>
            {task.provider_id && providerById(task.provider_id) && <button type="button" className="secondary-button" disabled={tools.busy} onClick={() => void openProvider(task)}>Открыть сайт</button>}
            {!skipped && importActions(task, response, response ? "Новая редакция" : "Импорт ответа", !active)}
            {response && <button type="button" className="secondary-button" disabled={loading} onClick={() => void viewResponse(response)}>Просмотреть</button>}
            {!response && !skipped && <button type="button" className="text-button danger-text" disabled={!active || tools.busy} onClick={() => setActionTask(task)}>Недоступно / замена</button>}
          </div>}
          {tools && task.kind === "S1_SYNTHESIS" && <>
            <div className="task-actions">
              <button type="button" className="secondary-button" disabled={loading || tools.busy} onClick={() => void loadS1Package()}>{s1Package ? "Обновить манифест" : "Показать пакет S1"}</button>
              <button type="button" className="secondary-button" disabled={tools.busy} onClick={() => void openProvider(task)}>Открыть новый чат ChatGPT</button>
              {importActions(task, response, response ? "Новая редакция S1" : "Импортировать S1", !active || Boolean(s1Package?.stale))}
              {response && <button type="button" className="secondary-button" disabled={loading} onClick={() => void viewResponse(response)}>Просмотреть S1</button>}
            </div>
            {s1Package && <section className="s1-package" aria-label="Части пакета S1">
              <p role="status">Скопировано частей: {copiedParts.size}/{s1Package.part_count}</p>
              <p className="response-meta">{s1Package.r0_complete ? "Полный R0 8/8" : "Частичный R0 с зафиксированным пропуском"} · {(s1Package.total_bytes).toLocaleString("ru-RU")} байт · SHA-256 {s1Package.package_sha256.slice(0, 12)}…</p>
              {s1Package.stale && <p className="field-error" role="alert">Пакет устарел: версии входных материалов изменились. Не используйте его как актуальный.</p>}
              <ol className="s1-part-list">
                {s1Package.parts.map((part) => <li key={part.part_index}>
                  <span>Часть {part.part_index + 1}/{s1Package.part_count} · {part.size_bytes.toLocaleString("ru-RU")} байт</span>
                  <button type="button" className="text-button" disabled={loading || tools.busy || s1Package.stale} onClick={() => void viewS1Part(part.part_index, part.size_bytes)}>Просмотреть</button>
                  <button type="button" className="secondary-button" disabled={loading || tools.busy || s1Package.stale} onClick={() => void copyS1Part(part.part_index)}>{copiedParts.has(part.part_index) ? "Скопировано" : "Копировать"}</button>
                </li>)}
              </ol>
              <p className="action-help">Передайте части по порядку в один новый чат. Синтез запускается инструкцией в последней части.</p>
            </section>}
          </>}
          {tools && task.kind === "S1_REVIEW" && (() => {
            const pkg = reviewPackages.find((item) => item.task_id === task.task_id);
            const copied = pkg ? reviewCopiedParts[pkg.package_id] ?? new Set<number>() : new Set<number>();
            return <>
              <div className="task-actions">
                {task.provider_id && providerById(task.provider_id) && <button type="button" className="secondary-button" disabled={tools.busy} onClick={() => void openProvider(task)}>Открыть новый чат</button>}
                {!skipped && importActions(task, response, response ? "Новая редакция" : "Импортировать рецензию", !active || !pkg || pkg.stale)}
                {response && <button type="button" className="secondary-button" disabled={loading} onClick={() => void viewResponse(response)}>Просмотреть рецензию</button>}
              </div>
              {pkg ? <section className="s1-package" aria-label={`Пакет рецензента ${task.provider_id}`}>
                <p role="status">Скопировано частей: {copied.size}/{pkg.part_count}</p>
                <p className="response-meta">S1 v{pkg.s1_result_version} · {pkg.r0_complete ? "Полный R0 8/8" : "Частичный R0"} · {pkg.total_bytes.toLocaleString("ru-RU")} байт · SHA-256 {pkg.package_sha256.slice(0, 12)}…</p>
                {pkg.stale && <p className="field-error" role="alert">Пакет относится к предыдущей версии S1 и заблокирован для отправки.</p>}
                <ol className="s1-part-list">
                  {pkg.parts.map((part) => <li key={part.part_index}>
                    <span>Часть {part.part_index + 1}/{pkg.part_count} · {part.size_bytes.toLocaleString("ru-RU")} байт</span>
                    <button type="button" className="text-button" disabled={loading || tools.busy || pkg.stale} onClick={() => void viewReviewPart(pkg, part.part_index, part.size_bytes)}>Просмотреть</button>
                    <button type="button" className="secondary-button" disabled={loading || tools.busy || pkg.stale} onClick={() => void copyReviewPart(pkg, part.part_index)}>{copied.has(part.part_index) ? "Скопировано" : "Копировать"}</button>
                  </li>)}
                </ol>
                <p className="action-help">Передайте все части по порядку в отдельный новый чат этого рецензента.</p>
              </section> : <p className="action-help">Загрузите манифест пакетов, чтобы просмотреть и скопировать задание.</p>}
            </>;
          })()}
          {tools && task.kind === "S2_SYNTHESIS" && <>
            <div className="task-actions">
              <button type="button" className="secondary-button" disabled={loading || tools.busy} onClick={() => void loadS2Package(false)}>{s2Package ? "Обновить манифест" : "Показать пакет S2"}</button>
              {phase === "S2" && (!s2Package || s2Package.stale) && <button type="button" className="primary-button compact-button" disabled={loading || tools.busy} onClick={() => void loadS2Package(true)}>Подготовить актуальный пакет</button>}
              {phase === "S2" && s2Package?.stale && <button type="button" className="text-button" disabled={loading || tools.busy} onClick={() => void prepareReviewers()}>Новые рецензии для изменённой S1</button>}
              {phase === "S2" && <button type="button" className="secondary-button" disabled={tools.busy} onClick={() => void openProvider(task)}>Открыть новый чат ChatGPT</button>}
              {(response || phase === "S2") && importActions(task, response, response ? "Новая редакция S2" : "Импортировать S2", !response && (!active || !s2Package || s2Package.stale))}
              {response && <button type="button" className="secondary-button" disabled={loading} onClick={() => void viewResponse(response)}>Просмотреть S2</button>}
            </div>
            {s2Package && <section className="s1-package" aria-label="Части пакета S2">
              <p role="status">Скопировано частей: {s2CopiedParts.size}/{s2Package.part_count}</p>
              <p className="response-meta">S1 v{s2Package.s1_result_version} · {s2Package.reviews.length}/3 рецензий · {s2Package.r0_complete ? "Полный R0 8/8" : "Частичный R0"} · {s2Package.total_bytes.toLocaleString("ru-RU")} байт · SHA-256 {s2Package.package_sha256.slice(0, 12)}…</p>
              {s2Package.context_warning && <p className="field-error" role="alert">Большой контекст: деление на части не гарантирует, что ChatGPT вместит и обработает весь пакет. Проверьте объём до отправки.</p>}
              {s2Package.stale && <p className="field-error" role="alert">Пакет устарел: версия S1 или одной из рецензий изменилась. Отправка заблокирована.</p>}
              <ol className="s1-part-list">
                {s2Package.parts.map((part) => <li key={part.part_index}>
                  <span>Часть {part.part_index + 1}/{s2Package.part_count} · {part.size_bytes.toLocaleString("ru-RU")} байт</span>
                  <button type="button" className="text-button" disabled={loading || tools.busy || s2Package.stale} onClick={() => void viewS2Part(part.part_index, part.size_bytes)}>Просмотреть</button>
                  <button type="button" className="secondary-button" disabled={loading || tools.busy || s2Package.stale} onClick={() => void copyS2Part(part.part_index)}>{s2CopiedParts.has(part.part_index) ? "Скопировано" : "Копировать"}</button>
                </li>)}
              </ol>
              <p className="action-help">Передайте все части по порядку в один новый чат ChatGPT Plus. Финализация начинается только после последней части.</p>
            </section>}
          </>}
          {tools && active && ["R0_RESPONSE", "SEARCH_EVIDENCE", "S1_REVIEW"].includes(task.kind)
            && ["PENDING", "PROMPT_READY", "AWAITING_USER", "UNAVAILABLE", "FAILED", "SKIPPED_WITH_REASON"].includes(task.status)
            && <div className="task-actions"><button type="button" className="text-button" disabled={tools.busy || readingTask !== null}
              onClick={() => void changeSkip(task)}>{skipped ? "Восстановить задание" : "Пропустить"}</button></div>}
          {task.gap_reason && <p className="task-reason">Причина: {task.gap_reason}</p>}
          {response && <p className="response-meta">Версия {response.version} · {response.size_bytes.toLocaleString("ru-RU")} байт · SHA-256 {response.sha256.slice(0, 12)}… · {new Date(response.created_at).toLocaleString("ru-RU")}</p>}
        </li>;
      })}
    </ul>}
    {localError && <p className="field-error" role="alert">{localError}</p>}
    {importSuccess && <div className="success-toast" role="status">{importSuccess}</div>}
    {prompt && <TextDialog title={`Задание · ${providerById(prompt.task.provider_id)?.label ?? prompt.task.provider_id} · v${prompt.version} · SHA-256 ${prompt.sha256.slice(0, 12)}…`} text={prompt.text} onClose={() => setPrompt(null)} />}
    {viewing && <TextDialog title={`Сохранённый ответ · версия ${viewing.response.version}`} text={viewing.text} onClose={() => setViewing(null)} />}
    {s1PartView && <TextDialog title={`Пакет S1 · часть ${s1PartView.index + 1}/${s1Package?.part_count ?? "?"}`} text={s1PartView.text} onClose={() => setS1PartView(null)} />}
    {reviewPartView && <TextDialog title={`${providerById(reviewPartView.package.provider_id)?.label ?? reviewPartView.package.provider_id} · часть ${reviewPartView.index + 1}/${reviewPartView.package.part_count}`} text={reviewPartView.text} onClose={() => setReviewPartView(null)} />}
    {s2PartView && <TextDialog title={`Пакет S2 · часть ${s2PartView.index + 1}/${s2Package?.part_count ?? "?"}`} text={s2PartView.text} onClose={() => setS2PartView(null)} />}
    {importDraft && tools && <ResponseImportDialog
      {...importDraft}
      onSave={saveImport}
      onClose={() => setImportDraft(null)}
    />}
    {actionTask && tools && <TaskRecoveryDialog task={actionTask} tasks={current} tools={tools} onClose={() => setActionTask(null)} />}
  </section>;
}

function TextDialog({ title, text, onClose }: { title: string; text: string; onClose: () => void }) {
  const dialogRef = useDialogFocus(onClose);
  return <div className="dialog-backdrop" role="presentation"><section ref={dialogRef} tabIndex={-1} className="dialog-card" role="dialog" aria-modal="true" aria-labelledby="text-dialog-title">
    <div className="dialog-heading"><h2 id="text-dialog-title">{title}</h2><button type="button" className="icon-button" onClick={onClose} aria-label="Закрыть">×</button></div>
    <pre className="text-viewer">{text}</pre>
  </section></div>;
}

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

function ResponseImportDialog({ task, current, clipboardText, onSave, onClose }: {
  task: ResearchTask;
  current?: ResponseMetadata;
  clipboardText?: string;
  onSave: TaskTools["onImport"];
  onClose: () => void;
}) {
  const [text, setText] = useState(clipboardText ?? "");
  const [model, setModel] = useState("");
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [error, setError] = useState("");
  const bytes = new TextEncoder().encode(text).byteLength;
  const valid = Boolean(text.trim()) && bytes <= MAX_RESPONSE_BYTES;
  const providerLabel = providerById(task.provider_id)?.label ?? task.provider_id ?? "Не указан";
  const requestClose = () => {
    if (!savingRef.current && (!text || window.confirm("Неподтверждённый текст не сохранён. Закрыть форму?"))) onClose();
  };
  const dialogRef = useDialogFocus(requestClose);
  const save = async () => {
    if (!valid || savingRef.current) return;
    savingRef.current = true;
    setSaving(true); setError("");
    try {
      if (clipboardText === text) {
        await onSave(task, text, current ? "revise" : "create", current?.version, model, "clipboard_manual");
      } else {
        await onSave(task, text, current ? "revise" : "create", current?.version, model);
      }
      onClose();
    } catch { setError("Ответ не сохранён. Текст оставлен в форме; восстановите соединение и повторите подтверждение."); }
    finally { savingRef.current = false; setSaving(false); }
  };
  return <div className="dialog-backdrop" role="presentation"><section ref={dialogRef} tabIndex={-1} className="dialog-card import-dialog" role="dialog" aria-modal="true" aria-labelledby="import-title" aria-busy={saving}>
    <div className="dialog-heading"><h2 id="import-title">{current ? "Новая редакция ответа" : "Импорт ответа"} · {providerLabel}</h2><button type="button" className="icon-button" disabled={saving} onClick={requestClose} aria-label="Закрыть">×</button></div>
    <p className="import-metadata">Источник: <strong>web_manual</strong> · Модель: <strong>{model.trim() || "не указана"}</strong></p>
    <label htmlFor="response-text">Текст из официального веб-чата</label>
    <textarea id="response-text" rows={14} value={text} onChange={(event) => setText(event.target.value)} disabled={saving} />
    <label htmlFor="reported-model">Указанная модель <span className="optional">необязательно</span></label>
    <input id="reported-model" value={model} onChange={(event) => setModel(event.target.value)} maxLength={200} disabled={saving} />
    <p className="byte-count">{bytes.toLocaleString("ru-RU")} / {(8 * 1024 * 1024).toLocaleString("ru-RU")} байт</p>
    {!text.trim() && <p className="field-error">Пустой ответ сохранить нельзя.</p>}
    {error && <p className="field-error" role="alert">{error}</p>}
    <div className="dialog-actions"><button type="button" className="primary-button" disabled={!valid || saving} onClick={() => void save()}>{saving ? "Сохранение…" : current ? "Сохранить новую редакцию" : "Импортировать"}</button></div>
  </section></div>;
}

function TaskRecoveryDialog({ task, tasks, tools, onClose }: { task: ResearchTask; tasks: ResearchTask[]; tools: TaskTools; onClose: () => void }) {
  const [reason, setReason] = useState(task.gap_reason ?? "");
  const [provider, setProvider] = useState("");
  const [error, setError] = useState("");
  const used = new Set(tasks.filter((item) => item.task_id !== task.task_id).map((item) => item.provider_id));
  const run = async (action: () => Promise<unknown>) => { try { setError(""); await action(); onClose(); } catch { setError("Изменение не сохранено. Проверьте состояние сессии и повторите."); } };
  const dialogRef = useDialogFocus(onClose);
  return <div className="dialog-backdrop" role="presentation"><section ref={dialogRef} tabIndex={-1} className="dialog-card" role="dialog" aria-modal="true" aria-labelledby="recovery-title">
    <div className="dialog-heading"><h2 id="recovery-title">Недоступный источник</h2><button type="button" className="icon-button" onClick={onClose} aria-label="Закрыть">×</button></div>
    <label htmlFor="gap-reason">Содержательная причина</label><textarea id="gap-reason" rows={4} value={reason} onChange={(event) => setReason(event.target.value)} />
    <div className="dialog-actions"><button type="button" className="secondary-button" disabled={!reason.trim()} onClick={() => void run(() => task.status === "UNAVAILABLE" ? tools.onSkip(task.task_id, reason) : tools.onUnavailable(task.task_id, reason))}>{task.status === "UNAVAILABLE" ? "Пропустить с причиной" : "Отметить недоступным"}</button></div>
    <label htmlFor="replacement-provider">Или назначить другой официальный сервис</label>
    <select id="replacement-provider" value={provider} onChange={(event) => setProvider(event.target.value)}><option value="">Выберите сервис</option>{PROVIDERS.filter((item) => !used.has(item.id)).map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select>
    <button type="button" className="primary-button" disabled={!provider} onClick={() => void run(() => tools.onReassign(task.task_id, provider))}>Переназначить</button>
    {error && <p className="field-error" role="alert">{error}</p>}
  </section></div>;
}

function DraftIntakeEditor({ session, busy, onSave }: {
  session: ResearchSession;
  busy: boolean;
  onSave: (question: string, title?: string, perplexityPrompt?: string) => Promise<void> | void;
}) {
  const [title, setTitle] = useState(session.title ?? "");
  const [question, setQuestion] = useState(session.question);
  const [perplexityPrompt, setPerplexityPrompt] = useState(session.perplexity_prompt ?? "");
  const [error, setError] = useState("");
  useEffect(() => {
    setTitle(session.title ?? "");
    setQuestion(session.question);
    setPerplexityPrompt(session.perplexity_prompt ?? "");
  }, [session.intake_version, session.question, session.title, session.perplexity_prompt]);
  const save = async () => {
    if (!question.trim()) { setError("Основной промпт не может быть пустым."); return; }
    setError("");
    await onSave(question, title.trim() || undefined, perplexityPrompt.trim() ? perplexityPrompt : undefined);
  };
  return <section className="question-block" aria-labelledby="draft-intake-heading">
    <h3 id="draft-intake-heading">Постановка исследования · версия {session.intake_version}</h3>
    <label htmlFor="draft-title">Название <span className="optional">необязательно</span></label>
    <input id="draft-title" value={title} onChange={(event) => setTitle(event.target.value)} maxLength={200} disabled={busy} />
    <label htmlFor="draft-main-prompt">Основной промпт для восьми R0</label>
    <textarea id="draft-main-prompt" rows={10} value={question} onChange={(event) => setQuestion(event.target.value)} disabled={busy} aria-describedby={error ? "draft-prompt-error" : undefined} />
    {error && <p id="draft-prompt-error" className="field-error" role="alert">{error}</p>}
    <label htmlFor="draft-perplexity-prompt">Поисковый промпт Perplexity <span className="optional">необязательно</span></label>
    <textarea id="draft-perplexity-prompt" rows={5} value={perplexityPrompt} onChange={(event) => setPerplexityPrompt(event.target.value)} disabled={busy} />
    <button type="button" className="secondary-button" disabled={busy || !question.trim()} onClick={() => void save()}>Сохранить изменения</button>
  </section>;
}

function ResearchPrompts({ question, perplexityPrompt }: { question: string; perplexityPrompt?: string | null }) {
  const [expanded, setExpanded] = useState(false);
  const [copyStatus, setCopyStatus] = useState("");
  const copy = async (label: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopyStatus(`${label}: промпт скопирован.`);
    } catch {
      setCopyStatus(`${label}: не удалось скопировать промпт.`);
    }
  };
  return <section className="research-prompts" aria-labelledby="research-prompts-heading">
    <div className="research-prompts-heading">
      <h3 id="research-prompts-heading">Промпты исследования</h3>
      <button type="button" className="text-button" aria-expanded={expanded} aria-controls="research-prompts-content" onClick={() => setExpanded((value) => !value)}>{expanded ? "Скрыть тексты" : "Показать тексты"}</button>
    </div>
    <ul className="research-prompt-list">
      <li><span><strong>Основной R0</strong><small>Промпт для восьми независимых ответов</small></span><button type="button" className="secondary-button compact-button" aria-label="Копировать Основной R0" onClick={() => void copy("Основной R0", question)}>Копировать</button></li>
      {perplexityPrompt && <li><span><strong>Perplexity</strong><small>Необязательный поисковый промпт</small></span><button type="button" className="secondary-button compact-button" aria-label="Копировать Perplexity" onClick={() => void copy("Perplexity", perplexityPrompt)}>Копировать</button></li>}
    </ul>
    {expanded && <div id="research-prompts-content" className="research-prompts-content">
      <h4>Основной R0</h4><pre className="text-viewer">{question}</pre>
      {perplexityPrompt && <><h4>Perplexity</h4><pre className="text-viewer">{perplexityPrompt}</pre></>}
    </div>}
    {copyStatus && <p className="copy-status" role="status">{copyStatus}</p>}
  </section>;
}

export function SessionOverview({ session, tasks, syncing, tools, onUpdateIntake }: {
  session: ResearchSession;
  tasks: ResearchTask[];
  syncing: boolean;
  tools?: TaskTools;
  onUpdateIntake?: (question: string, title?: string, perplexityPrompt?: string) => Promise<void> | void;
}) {
  return <article className="panel-card session-overview">
    <div className="session-title-row">
      <div>
        <p className="eyebrow">{phaseLabels[session.phase]} · rev. {session.revision}</p>
        <h2>{session.title || "Исследование без названия"}</h2>
      </div>
      <span className="status-badge session-status"><span aria-hidden="true">●</span>{statusLabels[session.status]}</span>
    </div>
    {syncing && <p className="sync-label" role="status">Синхронизация…</p>}
    {session.phase === "DRAFT" && onUpdateIntake
      ? <DraftIntakeEditor session={session} busy={tools?.busy ?? false} onSave={onUpdateIntake} />
      : <ResearchPrompts question={session.question} perplexityPrompt={session.perplexity_prompt} />}
    <PhaseTimeline phase={session.phase} />
    <TaskList key={session.session_id} tasks={tasks} phase={session.phase} tools={tools} active={session.status === "ACTIVE"} />
    {tasks.some((task) => task.status === "SKIPPED_WITH_REASON" || task.skip_history?.length) &&
      <details className="research-prompts">
        <summary>История пропусков</summary>
        <ul>{tasks.flatMap((task) => (task.skip_history?.length ? task.skip_history : task.status === "SKIPPED_WITH_REASON" ? [{
          provider_id: task.provider_id ?? "", phase: task.phase, reason: task.gap_reason ?? "",
          skipped_at: task.updated_at, manual: true,
        }] : []).map((skip, index) => <li key={`${task.task_id}-${index}`}>
          {providerById(skip.provider_id)?.label ?? skip.provider_id} · {phaseLabels[skip.phase]} · {new Date(skip.skipped_at).toLocaleString("ru-RU")} · {skip.reason}
        </li>))}</ul>
      </details>}
    <div className="future-placeholder">
      <strong>Следующий этап</strong>
      <p>{session.phase === "S1" ? "После сохранения S1 можно создать три независимых задания: DeepSeek, Grok и Gemini." : session.phase === "S1_REVIEW" ? "После 3/3 сервер подготовит финализацию S2." : session.phase === "S2" ? "Импорт действительного S2 завершит исследование автоматически." : session.phase === "DONE" ? "S2 сохранён неизменяемой версией; история исходных материалов доступна." : "Переход выполняется только после серверной проверки полноты текущего этапа."}</p>
    </div>
  </article>;
}

export function SessionActions({ session, tasks, busy, onStart, onPause, onResume, onRefresh, onAdvance }: {
  session: ResearchSession;
  tasks: ResearchTask[];
  busy: boolean;
  onStart: () => void;
  onPause: () => void;
  onResume: () => void;
  onRefresh: () => void;
  onAdvance: (gapReason?: string) => void;
}) {
  const currentTasks = tasks.filter((task) => task.phase === session.phase && task.status !== "STALE");
  const gateTasks = session.phase === "R0"
    ? currentTasks.filter((task) => task.kind === "R0_RESPONSE")
    : currentTasks;
  const received = gateTasks.filter((task) => task.status === "RECEIVED").length;
  const skipped = gateTasks.filter((task) => task.status === "SKIPPED_WITH_REASON").length;
  const expected = session.phase === "R0" ? 8 : session.phase === "S1_REVIEW" ? 3 : 1;
  const canAdvance = session.status === "ACTIVE" && received > 0 && received + skipped === expected;
  return <aside className="panel-card action-panel" aria-label="Действия сессии">
    <div className="section-heading compact"><p className="eyebrow">Управление</p><h2>Доступные действия</h2></div>
    {session.phase === "DRAFT" && session.status === "ACTIVE" &&
      <button className="primary-button full-width" type="button" onClick={onStart} disabled={busy}>Начать исследование <ArrowIcon /></button>}
    {session.status === "ACTIVE" && session.phase !== "DONE" &&
      <button className="secondary-button full-width" type="button" onClick={onPause} disabled={busy}>Пауза</button>}
    {["PAUSED", "BLOCKED"].includes(session.status) &&
      <button className="primary-button full-width" type="button" onClick={onResume} disabled={busy}>Возобновить</button>}
    <button className="secondary-button full-width" type="button" onClick={onRefresh} disabled={busy}><RefreshIcon />Обновить</button>
    {session.phase !== "DRAFT" && session.phase !== "S2" && session.phase !== "DONE" && <>
      <button className="secondary-button full-width" type="button" onClick={() => onAdvance()} disabled={busy || !canAdvance}>Следующий этап <ArrowIcon /></button>
    </>}
    {session.phase === "S1" && <p className="action-help">После получения S1 сервер создаст ровно три независимых reviewer package.</p>}
    {session.phase === "S2" && <p className="action-help">Передайте пакет вручную и импортируйте итог. Успешный импорт автоматически завершит исследование.</p>}
  </aside>;
}

export function ErrorBanner({ code, message, retry, onRetry, onDismiss }: {
  code: string;
  message: string;
  retry: boolean;
  onRetry?: () => void;
  onDismiss: () => void;
}) {
  return <div className="notice error-notice" role="alert">
    <StatusIcon state="error" />
    <div><strong>{code === "STALE_REVISION" ? "Сессия была изменена в другом окне" : "Операция не выполнена"}</strong><p>{message}</p>
      <div className="inline-actions">{retry && onRetry && <button type="button" className="secondary-button" onClick={onRetry}>Повторить с тем же запросом</button>}<button type="button" className="text-button" onClick={onDismiss}>Закрыть</button></div>
    </div>
  </div>;
}
