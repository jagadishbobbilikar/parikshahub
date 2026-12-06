import { useState, type FormEvent } from "react";
import { api, type Batch, type Operations, type ScoringRun, type Session } from "./api";
import { Badge, Empty, Feedback, formatDate, Heading, Meter, useAction, useResource } from "./ui";

const adminPath = "/api/portal/admin";

export function AdminAccess({ connect }: { connect: (token: string) => void }) {
  const action = useAction();
  return <>
    <Heading title="Exam administration" detail="Review allocation, generation and scoring with your administrator token." />
    <section className="panel access-panel">
      <Feedback error={action.error} />
      <form onSubmit={event => {
        event.preventDefault();
        const token = String(new FormData(event.currentTarget).get("token")).trim();
        void action.run(async () => { await api(`${adminPath}/operations`, { token }); connect(token); });
      }}>
        <label>Administrator access token<input name="token" type="password" autoComplete="off" required /></label>
        <button className="primary" disabled={action.busy}>{action.busy ? "Checking…" : "Open administration"}</button>
      </form>
    </section>
  </>;
}

export function AdminOverview({ token }: { token: string }) {
  const operations = useResource(signal => api<Operations>(`${adminPath}/operations`, { token, signal }), [token]);
  const action = useAction();
  const data = operations.value;
  return <>
    <Heading title="Exam administration" detail="Monitor seat allocation and background admit-card generation."
      action={<button onClick={operations.refresh} disabled={operations.loading}>Refresh operations</button>} />
    <Feedback error={operations.error || action.error} notice={action.notice} />
    {operations.loading && !data && <p role="status">Loading operations…</p>}
    {data && <>
      <div className="section-head"><h2>Seat allocation</h2></div>
      <dl className="stats">
        <div><dt>Submitted applications</dt><dd>{data.applications}</dd></div>
        <div><dt>Configured seats</dt><dd>{data.capacity}</dd></div>
        <div><dt>Allocated</dt><dd>{data.allocated}</dd></div>
        <div><dt>Unallocated</dt><dd>{data.unallocated}</dd></div>
      </dl>
      <p className="muted">Start allocation with the allocation worker. Refresh this view to see committed assignments.</p>
      <section className="panel">
        <div className="section-head"><div><h2>Admit-card generation</h2><p className="muted">Queue eligible applications and monitor the latest generation runs.</p></div>
          <button className="primary" disabled={action.busy} onClick={() => void action.run(async () => {
            const run = await api<{ totalJobs: number }>(`${adminPath}/admit-cards/enqueue`, { token, body: {} });
            operations.refresh();
            return `${run.totalJobs} admit-card job${run.totalJobs === 1 ? "" : "s"} queued.`;
          })}>{action.busy ? "Queueing…" : "Queue admit cards"}</button></div>
        {data.admitRuns.length ? <div className="run-list">{data.admitRuns.map(run => <article key={run.id}>
          <div className="section-head"><h3>{formatDate(run.createdAt)}</h3><Badge value={run.status} /></div>
          <Meter title="Processed" current={run.completedJobs} total={run.totalJobs} />
          <p className="muted">{run.failedJobs} failed · <span className="mono break">{run.id}</span></p>
        </article>)}</div> : <Empty title="No generation runs">Runs appear here after cards are queued.</Empty>}
      </section>
    </>}
  </>;
}

function SessionScoring({ session, token, onRefresh }: { session: Session; token: string; onRefresh: () => void }) {
  const [key, setKey] = useState(session.answerKeyVersions[0]?.id ?? "");
  const [normalization, setNormalization] = useState(session.normalizationStatistics[0]?.normalizationVersion.id ?? "");
  const action = useAction();
  const [active, setActive] = useState<ScoringRun>();
  const runs = active ? [active, ...session.scoringRuns.filter(run => run.id !== active.id)] : session.scoringRuns;
  const canStart = !!key && !!normalization && session._count.answerSheets > 0;
  const getRun = (id: string) => api<ScoringRun>(`/api/scoring/runs/${encodeURIComponent(id)}`, { token });
  const create = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const reason = new FormData(event.currentTarget).get("reason");
    void action.run(async () => {
      const run = await api<ScoringRun>("/api/scoring/runs", { token, body: {
        examSessionId: session.id, answerKeyVersionId: key, normalizationVersionId: normalization, reason,
      } });
      setActive(run); onRefresh();
      return "Scoring run accepted. Refresh the run to check worker progress.";
    });
  };
  return <>
    <Feedback error={action.error} notice={action.notice} />
    <section className="panel">
      <div className="section-head"><h2>Start a scoring run</h2><span className="muted">{session._count.answerSheets} registered sheets</span></div>
      {!canStart && <p className="muted">A run requires registered sheets, an answer key and a normalization version for this session.</p>}
      <form onSubmit={create}>
        <div className="fields">
          <label>Answer key<select value={key} onChange={event => setKey(event.target.value)} required>
            <option value="">Select an answer key</option>
            {session.answerKeyVersions.map(version => <option key={version.id} value={version.id}>Version {version.versionNumber} · {version.revisionReason}</option>)}
          </select></label>
          <label>Normalization<select value={normalization} onChange={event => setNormalization(event.target.value)} required>
            <option value="">Select a normalization version</option>
            {session.normalizationStatistics.map(({ normalizationVersion: version }) =>
              <option key={version.id} value={version.id}>Version {version.versionNumber} · {version.reason}</option>)}
          </select></label>
        </div>
        <label>Scoring reason<input name="reason" required maxLength={240} placeholder="Reason shown in candidate result history" /></label>
        <button className="primary" disabled={!canStart || action.busy}>Queue scoring run</button>
      </form>
    </section>
    <section className="panel">
      <h2>Scoring runs</h2>
      {runs.length === 0 ? <Empty title="No scoring runs">A queued run will appear here once the API accepts it.</Empty> :
        <div className="run-list">{runs.map(run => <article key={run.id}>
          <div className="section-head"><h3>{run.reason}</h3><Badge value={run.publishedAt ? "PUBLISHED" : run.status} /></div>
          <Meter title="Scored sheets" current={run.completedJobs} total={run.totalJobs} />
          <p className="muted">{run.failedJobs} failed · {run.skippedSheets} skipped{run.publishedAt && ` · Published ${formatDate(run.publishedAt)}`}</p>
          <div className="actions">
            <button disabled={action.busy} onClick={() => void action.run(async () => { setActive(await getRun(run.id)); onRefresh(); })}>Refresh run</button>
            {!run.publishedAt && <button className="primary"
              disabled={action.busy || run.status !== "COMPLETED" || run.failedJobs > 0 || run.skippedSheets > 0}
              onClick={() => void action.run(async () => {
                if (!window.confirm("Publish this run and make its results visible to candidates?")) return;
                setActive(await api<ScoringRun>(`/api/scoring/runs/${run.id}/publish`, { token, body: {} }));
                onRefresh(); return "Results published.";
              })}>Publish results</button>}
          </div>
        </article>)}</div>}
    </section>
  </>;
}

export function Scoring({ token }: { token: string }) {
  const sessions = useResource(signal => api<Session[]>(`${adminPath}/sessions`, { token, signal }), [token]);
  const [selection, setSelection] = useState("");
  const current = sessions.value?.find(session => session.id === selection) ?? sessions.value?.[0];
  return <>
    <Heading title="Scoring & publication" detail="Select the exam session and versioned scoring inputs, then publish completed results."
      action={<button onClick={sessions.refresh} disabled={sessions.loading}>Refresh sessions</button>} />
    <Feedback error={sessions.error} />
    {sessions.loading && !sessions.value ? <p role="status">Loading exam sessions…</p> : current ? <>
      <section className="panel session-selector"><label>Exam session<select value={current.id} onChange={event => setSelection(event.target.value)}>
        {sessions.value?.map(session => <option key={session.id} value={session.id}>Day {session.dayNumber} · Shift {session.shiftNumber}</option>)}
      </select></label></section>
      <SessionScoring key={current.id} token={token} session={current} onRefresh={sessions.refresh} />
    </> : !sessions.error && <section className="panel"><Empty title="No exam sessions">Configured sessions will appear here.</Empty></section>}
  </>;
}

export function Scanning() {
  const [batch, setBatch] = useState<Batch>();
  const action = useAction();
  return <>
    <Heading title="Scanning hub" detail="Check a batch’s persisted upload progress with the submitting hub’s credentials." />
    <section className="panel">
      <form onSubmit={event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        setBatch(undefined);
        void action.run(async () => {
          const id = String(data.get("submission")).trim();
          const token = String(data.get("token")).trim();
          setBatch(await api<Batch>(`/api/scanning/batches/${encodeURIComponent(id)}`, { token }));
        });
      }}>
        <div className="fields">
          <label>Hub access token<input name="token" type="password" autoComplete="off" required /></label>
          <label>Batch submission ID<input name="submission" autoComplete="off" required /></label>
        </div>
        <button className="primary" disabled={action.busy}>{action.busy ? "Checking…" : "Check upload progress"}</button>
      </form>
      <Feedback error={action.error} />
    </section>
    {batch && <section className="panel">
      <div className="section-head"><h2>Batch progress</h2><Badge value={batch.uploadCompletedAt ? "COMPLETED" : "UPLOADING"} /></div>
      <Meter title="Uploaded sheets" current={batch.uploadedSheetCount} total={batch.expectedSheetCount} />
      <dl className="details"><div><dt>Queued scoring jobs</dt><dd>{batch.queuedScoringJobCount}</dd></div>
        <div><dt>Upload completed</dt><dd>{formatDate(batch.uploadCompletedAt)}</dd></div></dl>
      {batch.missingSheetIds.length > 0 && <details><summary>Missing sheets ({batch.missingSheetIds.length})</summary>
        <ul>{batch.missingSheetIds.map(id => <li className="break" key={id}>{id}</li>)}</ul></details>}
    </section>}
  </>;
}

export function VerifyCard({ initialToken = "" }: { initialToken?: string }) {
  const [result, setResult] = useState<{ valid: boolean; version: number | null }>();
  const action = useAction();
  return <>
    <Heading title="Verify an admit card" detail="Check whether a card’s verification token belongs to a current, valid card." />
    <section className="panel access-panel">
      <form onSubmit={event => {
        event.preventDefault();
        const token = String(new FormData(event.currentTarget).get("token")).trim();
        setResult(undefined);
        void action.run(async () => {
          setResult(await api(`/api/admit-cards/verify/${encodeURIComponent(token)}`));
        });
      }}>
        <label>Verification token<input name="token" defaultValue={initialToken} required autoComplete="off" /></label>
        <button className="primary" disabled={action.busy}>{action.busy ? "Verifying…" : "Verify card"}</button>
      </form>
      <Feedback error={action.error} notice={result?.valid ? `Valid admit card, version ${result.version}.` : undefined} />
      {result && !result.valid && <p className="feedback error" role="status">This admit card is invalid or no longer active.</p>}
    </section>
  </>;
}
