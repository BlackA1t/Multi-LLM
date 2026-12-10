import { useEffect, useRef, useState } from "react";
import { SYNTHETIC_CLIPBOARD } from "../../state/clipboard-capture";

const LABELS: Record<string, string> = {
  DISABLED: "Выключен", SUSPENDED: "Приостановлен", WAITING: "Ожидание ответа",
  VALIDATING: "Проверка ответа", COMMITTING: "Сохранение ответа",
};

export function ClipboardSwitch({ sessionId, active }: { sessionId: string; active: boolean }) {
  const port = useRef<chrome.runtime.Port | undefined>(undefined);
  const [status, setStatus] = useState("DISABLED");
  const [provider, setProvider] = useState<string | null>(null);
  const [available, setAvailable] = useState(false);

  useEffect(() => {
    setStatus("DISABLED");
    setProvider(null);
    setAvailable(false);
    if (!SYNTHETIC_CLIPBOARD || !active) return;
    const connection = chrome.runtime.connect({ name: "clipboard-control" });
    port.current = connection;
    setAvailable(true);
    connection.onMessage.addListener((message) => {
      if (message?.kind === "clipboard.status" && Object.hasOwn(LABELS, message.state)) {
        setStatus(message.state);
        setProvider(typeof message.provider === "string" ? message.provider : null);
      }
    });
    connection.onDisconnect.addListener(() => {
      if (port.current === connection) {
        port.current = undefined;
        setStatus("DISABLED");
        setProvider(null);
        setAvailable(false);
      }
    });
    return () => {
      if (port.current === connection) port.current = undefined;
      connection.disconnect();
    };
  }, [sessionId, active]);

  if (!SYNTHETIC_CLIPBOARD) return null;
  const enabled = status !== "DISABLED";
  return <section aria-label="Синтетический автоимпорт">
    <label><input type="checkbox" checked={enabled} disabled={!active || !available} onChange={(event) => {
      port.current?.postMessage({ kind: event.target.checked ? "enable" : "disable", sessionId });
    }} /> Автоимпорт синтетических ответов</label>
    <p role="status">{LABELS[status]}{provider ? ` · ${provider}` : ""}</p>
  </section>;
}
