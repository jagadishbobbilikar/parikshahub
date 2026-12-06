import { StrictMode, useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Candidate, CandidateAccess } from "./candidate";
import { AdminAccess, AdminOverview, Scanning, Scoring, VerifyCard } from "./operations";
import { Feedback, useAction, useSessionValue } from "./ui";
import "./styles.css";

const candidateNavigation = [
  { href: "/", text: "Application", glyph: "▤" },
  { href: "/payment", text: "Payment", glyph: "₹" },
  { href: "/admit-card", text: "Admit card", glyph: "▱" },
  { href: "/results", text: "Results", glyph: "▥" },
];
const operatorNavigation = [
  { href: "/admin", text: "Administration", glyph: "◫" },
  { href: "/admin/scoring", text: "Scoring", glyph: "◎" },
  { href: "/scanning", text: "Scanning hub", glyph: "⛶" },
  { href: "/verify", text: "Verify a card", glyph: "✓" },
];

const getPage = () => window.location.pathname.replace(/\/+$/, "") || "/";

function App() {
  const [page, setPage] = useState(getPage);
  const [token, setToken] = useSessionValue("parikshahub.candidate");
  const [admin, setAdmin] = useSessionValue("parikshahub.admin");
  const [showNewToken, setShowNewToken] = useState(false);
  const copy = useAction();
  useEffect(() => {
    const pop = () => setPage(getPage());
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, []);
  useEffect(() => {
    const item = [...candidateNavigation, ...operatorNavigation].find(item => item.href === page);
    document.title = `${item?.text ?? "Examination portal"} · ParikshaHub`;
  }, [page]);

  const navigate = (event: MouseEvent<HTMLAnchorElement>, href: string) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (href !== page) {
      window.history.pushState(null, "", href);
      setPage(href);
      window.scrollTo(0, 0);
      document.getElementById("content")?.focus();
    }
  };
  const nav = (items: typeof candidateNavigation) => items.map(({ href, text, glyph }) =>
    <a key={href} href={href} aria-current={page === href ? "page" : undefined} onClick={event => navigate(event, href)}>
      <span className="nav-glyph" aria-hidden="true">{glyph}</span>{text}
    </a>);
  const isAdmin = page === "/admin" || page === "/admin/scoring";
  const isCandidate = candidateNavigation.some(item => item.href === page);
  let content: ReactNode;
  if (isCandidate) {
    content = token ? <Candidate key={token} token={token} page={page} /> :
      <CandidateAccess connect={(next, registered) => { setToken(next); setShowNewToken(!!registered); }} />;
  } else if (isAdmin) {
    content = admin ? page === "/admin" ? <AdminOverview token={admin} /> : <Scoring token={admin} /> : <AdminAccess connect={setAdmin} />;
  } else if (page === "/scanning") {
    content = <Scanning />;
  } else if (page === "/verify" || page.startsWith("/verify/")) {
    content = <VerifyCard initialToken={page.split("/")[2] ?? ""} />;
  } else {
    content = <section className="panel"><h1>Page not found</h1><a href="/" onClick={event => navigate(event, "/")}>Return to application</a></section>;
  }

  return <div className="shell">
    <a className="skip" href="#content">Skip to content</a>
    <aside className="sidebar">
      <a className="brand" href="/" onClick={event => navigate(event, "/")}>
        <span className="brand-mark" aria-hidden="true">P</span><span>ParikshaHub<small>Examination portal</small></span>
      </a>
      <nav aria-label="Portal navigation">
        <p className="nav-title">Candidate</p><div className="nav-group">{nav(candidateNavigation)}</div>
        <p className="nav-title">Exam operations</p><div className="nav-group">{nav(operatorNavigation)}</div>
      </nav>
    </aside>
    <div className="workspace">
      <header className="topbar">
        <span>Saptagiri State Recruitment Board</span>
        {isCandidate && token && <button className="text-button" onClick={() => { setToken(""); setShowNewToken(false); }}>Sign out</button>}
        {isAdmin && admin && <button className="text-button" onClick={() => setAdmin("")}>Sign out of administration</button>}
      </header>
      <main id="content" tabIndex={-1}>
        {isCandidate && showNewToken && token && <section className="panel token-panel">
          <h2>Save your private access token</h2>
          <p>You’ll need this token to access your application on another device or after signing out.</p>
          <label>Private access token<input readOnly value={token} onFocus={event => event.currentTarget.select()} /></label>
          <div className="actions"><button onClick={() => void copy.run(async () => {
            await navigator.clipboard.writeText(token);
            return "Token copied.";
          })}>Copy token</button><button className="primary" onClick={() => setShowNewToken(false)}>Done</button></div>
          <Feedback error={copy.error} notice={copy.notice} />
        </section>}
        {content}
      </main>
    </div>
  </div>;
}

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
