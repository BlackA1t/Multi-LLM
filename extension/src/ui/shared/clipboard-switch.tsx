import { useEffect, useRef, useState } from "react";
import { requestClipboardOrigin, SYNTHETIC_CLIPBOARD } from "../../state/clipboard-capture";
import { providerById } from "../../state/provider-catalog";

const LABELS: Record<string, string> = {
  DISABLED: "Выключен", SUSPENDED: "Приостановлен", WAITING: "Ожидание ответа",
  VALIDATING: "Проверка ответа", COMMITTING: "Сохранение ответа",
};

export function ClipboardSwitch({ sessionId, active }: { sessionId: string; active: boolean }) {
  const port = useRef<chrome.runtime.Port | undefined>(undefined);
  const [status, setStatus] = useState("DISABLED");
  const [provider, setProvider] = useState<string | null>(null);
  const [permission, setPermission] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [pending, setPending] = useState(false);

  function connect() {
    if (port.current) return port.current;
    const connection = chrome.runtime.connect({ name: "clipboard-control" });
    port.current = connection;
    connection.onMessage.addListener((message) => {
      if (port.current === connection && message?.kind === "clipboard.status" &&
          Object.hasOwn(LABELS, message.state)) {
        setPending(false);
        setStatus(message.state);
        setProvider(typeof message.provider === "string" ? message.provider : null);
        setPermission(typeof message.permission === "string" ? message.permission : null);
        setReason(message.reason === "unavailable" ? "Не удалось подключить захват к Native Host."
          : message.reason === "rejected" ? "Буфер не прошёл проверку автоимпорта. Проверьте ответ или импортируйте вручную."
          : "");
      }
    });
    connection.onDisconnect.addListener(() => {
      if (port.current === connection) {
        port.current = undefined;
        setStatus("DISABLED");
        setProvider(null);
        setPermission(null);
        setPending(false);
        setReason("Соединение с автоимпортом закрыто. При необходимости включите его снова.");
      }
    });
    return connection;
  }

  useEffect(() => {
    setStatus("DISABLED");
    setProvider(null);
    setPermission(null);
    setPending(false);
    setReason("");
    return () => {
      const connection = port.current;
      port.current = undefined;
      connection?.disconnect();
    };
  }, [sessionId, active]);

  const enabled = status !== "DISABLED";
  return <section aria-label={SYNTHETIC_CLIPBOARD ? "Синтетический автоимпорт" : "Автоимпорт ответов"}>
    <label><input type="checkbox" checked={enabled}
      disabled={!active || pending || typeof chrome.runtime.connect !== "function"}
      onChange={(event) => {
        setPending(true);
        setReason("");
        try {
          connect().postMessage({ kind: event.target.checked ? "enable" : "disable", sessionId });
        } catch {
          setPending(false);
          setReason("Не удалось подключить автоимпорт.");
        }
      }} /> {SYNTHETIC_CLIPBOARD ? "Автоимпорт синтетических ответов" : "Автоимпорт ответов"}</label>
    <p role="status">{pending ? "Подключение…" : LABELS[status]}
      {provider ? ` · ${SYNTHETIC_CLIPBOARD ? provider : providerById(provider)?.label ?? provider}` : ""}
      {reason && ` · ${reason}`}</p>
    {permission && <button type="button" onClick={() => {
      void requestClipboardOrigin(permission).then((granted) => {
        if (!granted) setReason("Разрешение не выдано. Ручной импорт по-прежнему доступен.");
      });
    }}>Разрешить {providerById(permission)?.label ?? permission}</button>}
  </section>;
}
