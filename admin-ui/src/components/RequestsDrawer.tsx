import { FormEvent, useCallback, useEffect, useState } from "react";
import { api, ApiError, CorrectionRequest } from "../api";
import { useAuth } from "../context/AuthContext";
import { formatDay, statusInfo } from "../utils/attendance";
import { formatClock } from "../utils/dateFormat";
import CorrectionItem from "./CorrectionItem";

interface Props {
  companyId: string;
  onClose: () => void;
  onChanged: () => void;
}

// Corrections managers asked for. An admin decides them here; a manager sees
// what became of theirs.
export default function RequestsDrawer({ companyId, onClose, onChanged }: Props) {
  const { user } = useAuth();
  const isManager = user!.role === "MANAGER";
  const [requests, setRequests] = useState<CorrectionRequest[] | null>(null);
  // Why a request couldn't be approved, by its id.
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [rejecting, setRejecting] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const r = await api.listCorrectionRequests(companyId);
    setRequests(r.requests);
  }, [companyId]);

  useEffect(() => {
    load().catch(() => setError("Failed to load the requests"));
  }, [load]);

  async function run(action: () => Promise<unknown>) {
    setError(null);
    setBusy(true);
    try {
      await action();
      onChanged();
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to save");
    } finally {
      setBusy(false);
    }
  }

  const approve = (ids: string[]) =>
    run(async () => {
      const { refused } = await api.decideRequests(companyId, ids, true, null);
      setProblems(Object.fromEntries(refused.map((r) => [r.id, r.problem])));
    });

  function reject(e: FormEvent, id: string) {
    e.preventDefault();
    run(async () => {
      await api.decideRequests(companyId, [id], false, note.trim() || null);
      setRejecting(null);
      setNote("");
    });
  }

  const waiting = requests?.filter((r) => r.status === "PENDING") ?? [];
  const decided = requests?.filter((r) => r.status !== "PENDING") ?? [];

  const heading = (r: CorrectionRequest) => (
    <div>
      {r.name ?? "PIN"} {r.name ? <span className="muted">(PIN {r.pin})</span> : r.pin}, {formatDay(r.date)}
    </div>
  );

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-drawer" onClick={(e) => e.stopPropagation()}>
        <h3>Correction requests</h3>
        {error && <div className="error-banner">{error}</div>}

        {requests && (
          <>
            {waiting.length === 0 && <p className="muted">Nothing is waiting.</p>}
            {!isManager && waiting.length > 1 && (
              <button
                type="button"
                className="btn btn-sm"
                style={{ marginBottom: 12 }}
                disabled={busy}
                onClick={() => approve(waiting.map((r) => r.id))}
              >
                Approve all {waiting.length}
              </button>
            )}
            <ul className="corrections">
              {waiting.map((r) => (
                <CorrectionItem key={r.id} correction={r} heading={heading(r)}>
                  {r.day && (
                    <div className="muted">
                      Now {statusInfo(r.day.status).label.toLowerCase()}
                      {r.day.punches.length > 0 &&
                        `, punches ${r.day.punches.map((t) => formatClock(t, { utc: true })).join(" · ")}`}
                    </div>
                  )}
                  {problems[r.id] && <div className="error-text">Not approved. {problems[r.id]}.</div>}
                  {rejecting === r.id ? (
                    <form onSubmit={(e) => reject(e, r.id)}>
                      <input
                        aria-label="Why it is rejected"
                        placeholder="Why? They see this (optional)"
                        value={note}
                        maxLength={200}
                        autoFocus
                        onChange={(e) => setNote(e.target.value)}
                      />
                      <div className="correction-actions">
                        <button type="submit" className="btn btn-sm btn-danger" disabled={busy}>
                          Reject
                        </button>
                        <button type="button" className="btn btn-sm" onClick={() => setRejecting(null)}>
                          Cancel
                        </button>
                      </div>
                    </form>
                  ) : isManager ? (
                    r.requestedBy === user!.email && (
                      <div className="correction-actions">
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busy}
                          onClick={() => run(() => api.takeBackCorrection(companyId, r.id))}
                        >
                          Withdraw
                        </button>
                      </div>
                    )
                  ) : (
                    <div className="correction-actions">
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={busy}
                        onClick={() => approve([r.id])}
                      >
                        Approve
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busy}
                        onClick={() => {
                          setRejecting(r.id);
                          setNote("");
                        }}
                      >
                        Reject
                      </button>
                    </div>
                  )}
                </CorrectionItem>
              ))}
            </ul>

            {decided.length > 0 && (
              <>
                <h3 style={{ marginTop: 28 }}>Decided in the last 30 days</h3>
                <ul className="corrections">
                  {decided.map((r) => (
                    <CorrectionItem key={r.id} correction={r} heading={heading(r)} />
                  ))}
                </ul>
              </>
            )}
          </>
        )}
        <button className="btn" type="button" style={{ marginTop: 16 }} onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}
