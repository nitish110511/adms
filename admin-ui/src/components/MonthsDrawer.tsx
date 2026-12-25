import { FormEvent, useCallback, useEffect, useState } from "react";
import { Lock } from "lucide-react";
import { api, ApiError, AttendanceMonth, MonthCheck } from "../api";
import { ATTENDANCE_STATUSES, formatMonth } from "../utils/attendance";
import { formatDateOnly, formatDateTime } from "../utils/dateFormat";

const day = (date: string) => formatDateOnly(date, { utc: true });

interface Props {
  companyId: string;
  companyName: string;
  onClose: () => void;
  onChanged: () => void;
}

// Locks months once their attendance is final, and unlocks them again.
export default function MonthsDrawer({ companyId, companyName, onClose, onChanged }: Props) {
  const [months, setMonths] = useState<AttendanceMonth[] | null>(null);
  // The month being locked or unlocked.
  const [open, setOpen] = useState<AttendanceMonth | null>(null);
  const [check, setCheck] = useState<MonthCheck | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => api.listAttendanceMonths(companyId).then((r) => setMonths(r.months)), [companyId]);
  useEffect(() => {
    load().catch(() => setError("Failed to load the months"));
  }, [load]);

  async function run(action: () => Promise<unknown>) {
    setError(null);
    setBusy(true);
    try {
      await action();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to save");
    } finally {
      setBusy(false);
    }
  }

  function choose(month: AttendanceMonth) {
    setOpen(month);
    setCheck(null);
    setAccepted(false);
    setReason("");
    run(async () => setCheck((await api.checkAttendanceMonth(companyId, month.month)).check));
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    const { month, lock } = open!;
    run(async () => {
      if (lock) await api.unlockMonth(companyId, month, reason, accepted);
      else await api.lockMonth(companyId, month, accepted);
      setOpen(null);
      onChanged();
      await load();
    });
  }

  const buttons = (label: string, danger: boolean, allowed: boolean) => (
    <div className="correction-actions">
      <button
        className={`btn btn-sm ${danger ? "btn-danger" : "btn-primary"}`}
        type="submit"
        disabled={busy || !allowed}
      >
        {label}
      </button>
      <button className="btn btn-sm" type="button" onClick={() => setOpen(null)}>
        Cancel
      </button>
    </div>
  );
  const acceptBox = (text: string) => (
    <label className="check-row">
      <input type="checkbox" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} />
      {text}
    </label>
  );

  function lockForm({ month }: AttendanceMonth, { people, days, counts, deletedTo, problem }: MonthCheck) {
    if (problem) {
      return (
        <div className="month-form">
          <div className="error-text">{problem}.</div>
          <div className="correction-actions">
            <button className="btn btn-sm" type="button" onClick={() => setOpen(null)}>
              Close
            </button>
          </div>
        </div>
      );
    }
    const missing = counts.MISSING_PUNCH ?? 0;
    return (
      <form className="month-form" onSubmit={onSubmit}>
        <div>
          {people} {people === 1 ? "person" : "people"}, {days} days:{" "}
          {ATTENDANCE_STATUSES.filter((s) => counts[s.id])
            .map((s) => `${counts[s.id]} ${s.label.toLowerCase()}`)
            .join(", ")}
        </div>
        {missing > 0 && (
          <div className="warn-text">
            {missing === 1 ? "One day still has" : `${missing} days still have`} a missing punch, so{" "}
            {missing === 1 ? "its" : "their"} hours don't count.
          </div>
        )}
        {deletedTo && (
          <>
            <div className="warn-text">
              Punches up to {day(deletedTo)} were already deleted. Attendance until then is missing or incomplete, and
              will stay that way.
            </div>
            {acceptBox("Lock it anyway")}
          </>
        )}
        {buttons(`Lock ${formatMonth(month)}`, false, !deletedTo || accepted)}
      </form>
    );
  }

  const unlockForm = ({ month }: AttendanceMonth, { days, daysLost }: MonthCheck) => (
    <form className="month-form" onSubmit={onSubmit}>
      <div>Its attendance will be calculated again, with the shifts, holidays and punches there are now.</div>
      {daysLost > 0 && (
        <>
          <div className="error-text">
            The punches behind {daysLost} of its {days} days have been deleted since. That attendance exists only here,
            and would be lost.
          </div>
          {acceptBox("Unlock it and lose that attendance")}
        </>
      )}
      <input
        aria-label="Why it is unlocked"
        placeholder="Why?"
        value={reason}
        maxLength={200}
        autoFocus
        onChange={(e) => setReason(e.target.value)}
        required
      />
      {buttons(`Unlock ${formatMonth(month)}`, true, daysLost === 0 || accepted)}
    </form>
  );

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-drawer" onClick={(e) => e.stopPropagation()}>
        <h3>Lock months of {companyName}</h3>
        <p className="muted">
          Lock a month once its attendance is final, for instance when wages are paid. Its figures then stay as they
          are, whatever happens to shifts, holidays or punches later.
        </p>
        {error && <div className="error-banner">{error}</div>}
        {months?.length === 0 && <p className="muted">There is no attendance yet.</p>}

        <ul className="corrections">
          {months?.map((m) => {
            const { month, lock, over, lockableFrom } = m;
            // Newest first, below the lock that applies now.
            const past = (lock ? m.events.slice(0, -1) : [...m.events]).reverse();
            return (
              <li className="correction" key={month}>
                <div className="month-row">
                  <div>
                    <strong>{formatMonth(month)}</strong>{" "}
                    {lock && (
                      <span className="badge badge-info">
                        <Lock size={11} aria-hidden /> Locked
                      </span>
                    )}
                    <div className="muted">
                      {lock
                        ? `Locked by ${lock.by}, ${formatDateTime(lock.at)}`
                        : over
                          ? "Not locked"
                          : `Can be locked from ${day(lockableFrom)}`}
                    </div>
                  </div>
                  {(lock || over) && open?.month !== month && (
                    <button type="button" className="btn btn-sm" disabled={busy} onClick={() => choose(m)}>
                      {lock ? "Unlock" : "Lock"}
                    </button>
                  )}
                </div>
                {lock !== null && lock.latePunches > 0 && (
                  <div className="warn-text">
                    {lock.latePunches === 1 ? "One punch" : `${lock.latePunches} punches`} arrived after that. To take{" "}
                    {lock.latePunches === 1 ? "it" : "them"} in, unlock the month and lock it again.
                  </div>
                )}
                {past.map((e) => (
                  <div className="muted" key={e.at}>
                    {e.locked ? "Locked" : "Unlocked"} by {e.by}, {formatDateTime(e.at)}
                    {e.reason && `: ${e.reason}`}
                  </div>
                ))}
                {open?.month === month && check && (lock ? unlockForm(m, check) : lockForm(m, check))}
              </li>
            );
          })}
        </ul>
        <button className="btn" type="button" onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}
