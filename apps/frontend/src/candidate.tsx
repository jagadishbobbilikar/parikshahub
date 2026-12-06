import { useState, type FormEvent } from "react";
import { api, ApiError, saveAdmitCard, type Application, type Card, type Payment, type ResultRevision } from "./api";
import { Badge, Empty, Feedback, formatDate, formatPayment, Heading, label, useAction, useResource } from "./ui";

const portal = "/api/portal/candidate";
const formValues = (event: FormEvent<HTMLFormElement>) => {
  event.preventDefault();
  return new FormData(event.currentTarget);
};

export function CandidateAccess({ connect }: { connect: (token: string, newRegistration?: boolean) => void }) {
  const [mode, setMode] = useState<"register" | "token">("register");
  const action = useAction();
  return <>
    <div className="welcome">
      <span className="eyebrow">Candidate services</span>
      <h1>Examination portal</h1>
      <p>Submit your application, track your fee and exam seat, and view your admit card and published results.</p>
    </div>
    <section className="panel access-panel">
      <div className="segmented" aria-label="Candidate access options">
        <button type="button" aria-pressed={mode === "register"} onClick={() => setMode("register")}>New candidate</button>
        <button type="button" aria-pressed={mode === "token"} onClick={() => setMode("token")}>Use access token</button>
      </div>
      <Feedback error={action.error} />
      {mode === "register" ? <form onSubmit={event => {
        const input = formValues(event);
        void action.run(async () => {
          const data = await api<{ admitCardAccessToken: string }>("/api/candidates/register", {
            body: Object.fromEntries(input),
          });
          connect(data.admitCardAccessToken, true);
        });
      }}>
        <h2>Register as a candidate</h2>
        <div className="fields">
          <label>Full name<input name="fullName" autoComplete="name" required maxLength={120} /></label>
          <label>Email address<input name="email" type="email" autoComplete="email" required maxLength={160} /></label>
          <label>Mobile number<input name="mobile" type="tel" autoComplete="tel" required maxLength={24} /></label>
          <label>Date of birth<input name="dateOfBirth" type="date" required max={new Date().toISOString().slice(0, 10)} /></label>
        </div>
        <button className="primary" disabled={action.busy}>{action.busy ? "Registering…" : "Register"}</button>
      </form> : <form onSubmit={event => {
        const input = formValues(event);
        void action.run(async () => {
          const token = String(input.get("token")).trim();
          await api(`${portal}/application`, { token });
          connect(token);
        });
      }}>
        <h2>Return to your application</h2>
        <p className="muted">Use the private token you received when registering.</p>
        <label>Candidate access token<input name="token" type="password" autoComplete="off" required /></label>
        <button className="primary" disabled={action.busy}>{action.busy ? "Checking…" : "Continue"}</button>
      </form>}
    </section>
  </>;
}

function ApplicationForm({ token, onSaved }: { token: string; onSaved: () => void }) {
  const action = useAction();
  const districts = useResource(signal => api<string[]>("/api/portal/districts", { signal }), []);
  return <section className="panel">
    <h2>Submit an application</h2>
    <p className="muted">List three districts in preference order and tell us what you need on exam day.</p>
    <Feedback error={action.error || districts.error} notice={action.notice} />
    <form onSubmit={event => {
      const input = formValues(event);
      void action.run(async () => {
        await api(`${portal}/application`, { token, body: {
          districtPreference1: input.get("districtPreference1"),
          districtPreference2: input.get("districtPreference2"),
          districtPreference3: input.get("districtPreference3"),
          requiresGroundFloor: input.has("requiresGroundFloor"),
          requiresScribe: input.has("requiresScribe"),
        } });
        onSaved();
        return "Application submitted.";
      });
    }}>
      <datalist id="districts">{districts.value?.map(name => <option key={name} value={name} />)}</datalist>
      <div className="fields three">
        {["First", "Second", "Third"].map((rank, index) => <label key={rank}>{rank} district preference
          <input name={`districtPreference${index + 1}`} list="districts" required maxLength={120} />
        </label>)}
      </div>
      <fieldset><legend>Accessibility</legend>
        <label className="check"><input type="checkbox" name="requiresGroundFloor" /> I need a ground-floor seat</label>
        <label className="check"><input type="checkbox" name="requiresScribe" /> I need a scribe</label>
      </fieldset>
      <button className="primary" disabled={action.busy}>{action.busy ? "Submitting…" : "Submit application"}</button>
    </form>
  </section>;
}

function Allocation({ application }: { application: Application }) {
  const { allocation } = application;
  const seat = allocation?.seat;
  return <section className="panel">
    <div className="section-head"><h2>Exam allocation</h2>{allocation && <Badge value={allocation.status} />}</div>
    {seat ? <dl className="details">
      <div><dt>Exam centre</dt><dd>{seat.centreSession.centre.name}</dd></div>
      <div><dt>District</dt><dd>{seat.centreSession.centre.district.name}</dd></div>
      <div><dt>Schedule</dt><dd>Day {seat.centreSession.session.dayNumber} · Shift {seat.centreSession.session.shiftNumber}</dd></div>
      <div><dt>Seat</dt><dd>{seat.seatNumber}</dd></div>
      <div><dt>District preference</dt><dd>{allocation.preferenceRank ?? "—"}</dd></div>
      <div><dt>Accessibility</dt><dd>{[seat.groundFloorCompatible && "Ground floor", seat.scribeAvailable && "Scribe available"].filter(Boolean).join(" · ") || "Standard seat"}</dd></div>
    </dl> : <Empty title={allocation ? "Seat not assigned" : "Allocation pending"}>
      {allocation?.failureReason ? label(allocation.failureReason) : "Your centre, shift and seat will appear after allocation."}
    </Empty>}
  </section>;
}

function PaymentPage({ token, application, refresh }: { token: string; application?: Application | null; refresh: () => void }) {
  const action = useAction();
  const features = useResource(signal => api<{ demoPayments: boolean }>("/api/portal/features", { signal }), []);
  const payment = application?.payment;
  return <>
    <Heading title="Payment" detail="Check the application fee and confirm your payment status." />
    {!application ? <section className="panel"><Empty title="Application required">Submit your application to open a payment.</Empty></section> :
      <section className="panel">
        <div className="section-head"><h2>Application fee</h2>{payment && <Badge value={payment.status} />}</div>
        {payment ? <p className="amount">{formatPayment(payment.amountPaisa, payment.currency)}</p> :
          <p className="muted">{application.feeWaiverEligible ? "A fee waiver is available for this application." : "Initiate payment to see the fee for your application."}</p>}
        {payment?.paidAt && <p className="muted">Paid {formatDate(payment.paidAt)}</p>}
        <Feedback error={action.error} notice={action.notice} />
        <div className="actions">
          {!payment && application.status === "SUBMITTED" && <button className="primary" type="button" disabled={action.busy} onClick={() => void action.run(async () => {
            await api<Payment>(`${portal}/payment`, { token, body: {} }); refresh(); return "Payment initiated.";
          })}>Initiate payment</button>}
          {payment?.status === "PENDING" && features.value?.demoPayments && <button className="primary" type="button" disabled={action.busy} onClick={() => void action.run(async () => {
            await api<Payment>(`${portal}/payment/demo`, { token, body: {} }); refresh(); return "The simulator confirmed the payment.";
          })}>Simulate successful payment</button>}
          {payment && <button type="button" disabled={action.busy} onClick={() => void action.run(async () => {
            try {
              const current = await api<Payment>(`${portal}/payment`, { token });
              refresh();
              return `Payment status: ${label(current.status)}.`;
            } catch (error) {
              if (error instanceof ApiError && error.status === 504) refresh();
              throw error;
            }
          })}>{action.busy ? "Checking…" : "Refresh payment status"}</button>}
        </div>
      </section>}
  </>;
}

function AdmitPage({ token, application }: { token: string; application?: Application | null }) {
  const cards = useResource(signal => application ? api<Card>(
    `/api/applications/${application.id}/admit-card/status`, { token, signal }
  ) : Promise.resolve(null), [application?.id, token]);
  const action = useAction();
  return <>
    <Heading title="Admit card" detail="Track generation and download the PDF for your current exam allocation."
      action={application && <button onClick={cards.refresh} disabled={cards.loading}>Refresh card status</button>} />
    {application ? <>
      <section className="panel">
        <div className="section-head"><h2>Card status</h2>{cards.value && <Badge value={cards.value.status} />}</div>
        <Feedback error={cards.error || action.error} notice={action.notice} />
        {cards.loading ? <p role="status" className="muted">Checking admit card…</p> : cards.value?.downloadAvailable ?
          <div className="actions"><button className="primary" disabled={action.busy} onClick={() => void action.run(async () => {
            await saveAdmitCard(application.id, token, application.applicationNumber);
            return "PDF download started.";
          })}>Download PDF</button><span className="muted">Version {cards.value.version} · {formatDate(cards.value.generatedAt)}</span></div>
          : !cards.error && <Empty title="PDF unavailable">The download becomes available when your active card is ready.</Empty>}
      </section>
      <section className="panel">
        <h2>Candidate photo</h2>
        <p className="muted">Upload a clear PNG or JPEG portrait, up to 5 MB.</p>
        <form onSubmit={event => {
          const input = formValues(event);
          void action.run(async () => {
            const photo = input.get("photo");
            if (!(photo instanceof File) || photo.size === 0 || photo.size > 5 * 1024 * 1024 || !["image/png", "image/jpeg"].includes(photo.type)) {
              throw new Error("Choose a PNG or JPEG photo up to 5 MB.");
            }
            const response = await fetch("/api/candidates/me/photo", {
              method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": photo.type },
              body: photo, signal: AbortSignal.timeout(30_000),
            });
            const result = await response.json().catch(() => null);
            if (!response.ok) throw new Error(result?.message ?? "The photo could not be uploaded.");
            cards.refresh();
            return result.data?.admitCard ? "Photo saved. Your replacement card is queued." : "Photo saved.";
          });
        }}>
          <label>Portrait file<input name="photo" type="file" accept="image/png,image/jpeg" required /></label>
          <button disabled={action.busy}>Upload photo</button>
        </form>
      </section>
    </> : <section className="panel"><Empty title="Application required">Submit your application before checking for an admit card.</Empty></section>}
  </>;
}

function ResultsPage({ token }: { token: string }) {
  const results = useResource(signal => api<ResultRevision[]>("/api/scoring/results/history", { token, signal }), [token]);
  return <>
    <Heading title="Published results" detail="Review your marks and see why they changed between published revisions."
      action={<button onClick={results.refresh} disabled={results.loading}>Refresh results</button>} />
    <Feedback error={results.error} />
    {results.loading ? <p role="status" className="muted">Loading published results…</p> :
      !results.error && !results.value?.length ? <section className="panel"><Empty title="No published results">Your marks will appear here once results are published.</Empty></section> :
      results.value?.map(result => <article className="panel revision" key={result.id}>
        <div className="section-head"><div><span className="eyebrow">Revision {result.revision}</span><h2>{result.answerSheet.logicalSheetId}</h2></div><Badge value="PUBLISHED" /></div>
        <dl className="details">
          <div><dt>Raw marks</dt><dd>{Number(result.rawMarks).toFixed(2)}</dd></div>
          <div><dt>Normalized marks</dt><dd>{Number(result.normalizedMarks).toFixed(2)}</dd></div>
          <div><dt>Answer key</dt><dd>Version {result.answerKeyVersion.versionNumber}</dd></div>
          <div><dt>Normalization</dt><dd>Version {result.normalizationVersion.versionNumber}</dd></div>
        </dl>
        <h3>Revision reason</h3><p>{result.reason}</p>
      </article>)}
  </>;
}

export function Candidate({ token, page }: { token: string; page: string }) {
  const application = useResource(signal => api<Application | null>(`${portal}/application`, { token, signal }), [token]);
  if (page === "/results") return <ResultsPage token={token} />;
  if (application.loading && application.value === undefined) return <p role="status" className="muted">Loading your application…</p>;
  if (application.error) return <section className="panel"><Feedback error={application.error} /><button onClick={application.refresh}>Try again</button></section>;
  if (page === "/payment") return <PaymentPage token={token} application={application.value} refresh={application.refresh} />;
  if (page === "/admit-card") return <AdmitPage token={token} application={application.value} />;
  const data = application.value;
  return <>
    <Heading title="My application" detail="Manage your exam application and check your seat assignment."
      action={data && <button onClick={application.refresh} disabled={application.loading}>Refresh application</button>} />
    {data ? <>
      <section className="panel application-summary">
        <div className="section-head"><h2>Application details</h2><Badge value={data.status} /></div>
        <dl className="details">
          <div><dt>Application number</dt><dd className="break">{data.applicationNumber}</dd></div>
          <div><dt>Submitted</dt><dd>{formatDate(data.submittedAt)}</dd></div>
          <div><dt>District preferences</dt><dd>{data.districtPreference1} · {data.districtPreference2} · {data.districtPreference3}</dd></div>
        </dl>
      </section>
      <Allocation application={data} />
    </> : <ApplicationForm token={token} onSaved={application.refresh} />}
  </>;
}
