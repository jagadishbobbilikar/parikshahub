import { useEffect, useState, type ReactNode } from "react";

export function useSessionValue(key: string) {
  const [value, setValue] = useState(() => sessionStorage.getItem(key) ?? "");
  const save = (next: string) => {
    if (next) sessionStorage.setItem(key, next);
    else sessionStorage.removeItem(key);
    setValue(next);
  };
  return [value, save] as const;
}

export function useResource<T>(load: (signal: AbortSignal) => Promise<T>, dependencies: readonly unknown[]) {
  const [attempt, setAttempt] = useState(0);
  const [value, setValue] = useState<T>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    const request = new AbortController();
    setLoading(true);
    setError("");
    load(request.signal)
      .then(data => { if (!request.signal.aborted) setValue(data); })
      .catch(reason => { if (!request.signal.aborted) setError(errorText(reason)); })
      .finally(() => { if (!request.signal.aborted) setLoading(false); });
    return () => request.abort();
  }, [...dependencies, attempt]);
  return { value, error, loading, refresh: () => setAttempt(previous => previous + 1) };
}

export const errorText = (error: unknown) => {
  if (error instanceof TypeError) return "The service could not be reached. Check your connection and try again.";
  return error instanceof Error ? error.message : "Something went wrong. Try again.";
};

export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const run = async (action: () => Promise<string | void>) => {
    setBusy(true); setError(""); setNotice("");
    try { setNotice(await action() ?? ""); }
    catch (reason) { setError(errorText(reason)); }
    finally { setBusy(false); }
  };
  return { busy, error, notice, run };
}

export function Feedback({ error, notice }: { error?: string; notice?: string }) {
  return <>
    {error && <p className="feedback error" role="alert">{error}</p>}
    {notice && <p className="feedback success" role="status">{notice}</p>}
  </>;
}

export function Heading({ title, detail, action }: { title: string; detail: string; action?: ReactNode }) {
  return <header className="page-heading"><div><h1>{title}</h1><p>{detail}</p></div>{action}</header>;
}

export function Empty({ title, children }: { title: string; children: ReactNode }) {
  return <div className="empty"><span className="empty-icon" aria-hidden="true">–</span><h3>{title}</h3><div>{children}</div></div>;
}

export const label = (value: string) => value.toLowerCase().split("_").map(word => word[0]?.toUpperCase() + word.slice(1)).join(" ");

export function Badge({ value }: { value: string }) {
  const shade = ["READY", "SUCCEEDED", "WAIVED", "ALLOCATED", "COMPLETED", "PUBLISHED", "SUBMITTED"].includes(value) ? "positive"
    : ["FAILED", "INVALIDATED", "WITHDRAWN", "REJECTED"].includes(value) ? "negative" : "neutral";
  return <span className={`badge ${shade}`}><span aria-hidden="true" />{label(value)}</span>;
}

export const formatDate = (value?: string | null) => value ? new Intl.DateTimeFormat("en-IN", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata",
}).format(new Date(value)) + " IST" : "—";

export const formatPayment = (paisa: number, currency: string) =>
  new Intl.NumberFormat("en-IN", { style: "currency", currency }).format(paisa / 100);

export function Meter({ current, total, title }: { current: number; total: number; title: string }) {
  return <div className="meter"><div><span>{title}</span><strong>{current} / {total}</strong></div>
    <progress aria-label={title} value={current} max={total || 1} /></div>;
}
