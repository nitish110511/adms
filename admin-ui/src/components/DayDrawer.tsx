import { FormEvent, useCallback, useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, Undo2 } from "lucide-react";
import { api, ApiError, AttendanceDayDetail } from "../api";
import { formatMinutes, isNextDay, statusInfo } from "../utils/attendance";
import { formatClock } from "../utils/dateFormat";
import type { PersonRef } from "./AttendanceTables";
import CorrectionFields, { newCorrection, toChange } from "./CorrectionFields";
import CorrectionItem from "./CorrectionItem";
import DateField from "./DateField";
import IconButton from "./IconButton";

const DAY = 24 * 60 * 60 * 1000;
const shifted = (date: string, days: number) => new Date(Date.parse(date) + days * DAY).toISOString().slice(0, 10);

const PUNCH_NOTES: Record<AttendanceDayDetail["punches"][number]["state"], string | null> = {
  COUNTED: null,
  REPEATED: "repeated, so not counted",
  BETWEEN: "in between, so not counted",
  IGNORED: "ignored",
};
// Someone who walks past the device all day has dozens in between. More than
// this many are shown as one line at first.
const MAX_BETWEEN = 3;

interface Props {
  companyId: string;
  person: PersonRef;
  date: string;
  // Managers send a request; an admin's correction applies at once.
  isManager: boolean;
  onClose: () => void;
  onChanged: () => void;
}

// One day of one person: its punches, what was changed by hand, and a form to
// correct it.
export default function DayDrawer({ companyId, person, date: first, isManager, onClose, onChanged }: Props) {
  const { pin } = person;
  const [date, setDate] = useState(first);
  const [day, setDay] = useState<AttendanceDayDetail | null>(null);
  const [value, setValue] = useState(newCorrection);
  const [unfolded, setUnfolded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const { day: fresh } = await api.getAttendanceDay(companyId, pin, date);
    return fresh;
  }, [companyId, pin, date]);

  useEffect(() => {
    let stale = false;
    setValue(newCorrection());
    setUnfolded(false);
    setError(null);
    load().then(
      (fresh) => !stale && setDay(fresh),
      (err) => !stale && setError(err instanceof ApiError ? err.message : "Failed to load this day")
    );
    return () => {
      stale = true;
    };
  }, [load]);

  async function run(action: () => Promise<unknown>): Promise<AttendanceDayDetail | null> {
    setError(null);
    setBusy(true);
    try {
      await action();
      onChanged();
      const fresh = await load();
      setDay(fresh);
      setValue(newCorrection());
      return fresh;
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to save");
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const fresh = await run(() =>
      api.addCorrections(companyId, { days: [{ pin, date }], reason: value.reason, change: toChange(value) })
    );
    // Stays open while the day still lacks a punch, for the next one.
    if (fresh && (isManager || fresh.row?.status !== "MISSING_PUNCH")) onClose();
  }

  const name = day?.name ?? person.name;
  const row = day?.date === date ? day.row : null;
  const info = row && statusInfo(row.status);
  const between = day?.punches.filter((p) => p.state === "BETWEEN") ?? [];
  const folded = !unfolded && between.length > MAX_BETWEEN;

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-drawer" onClick={(e) => e.stopPropagation()}>
        <h3>
          {name ?? "PIN"} {name ? `(PIN ${pin})` : pin}
        </h3>
        <div className="day-stepper">
          <IconButton icon={ChevronLeft} label="Day before" onClick={() => setDate(shifted(date, -1))} />
          <DateField id="correction-date" label="Day" value={date} onChange={setDate} />
          <IconButton icon={ChevronRight} label="Day after" onClick={() => setDate(shifted(date, 1))} />
        </div>

        {day && day.date === date && (
          <>
            <p>
              {info ? (
                <span className={`badge ${info.badge}`}>{info.label}</span>
              ) : (
                <span className="muted">No attendance yet</span>
              )}
              {row?.hours != null && <span className="cell-note">{row.hours.toFixed(2)} hours</span>}
              {row?.overtimeMinutes != null && (
                <span className="cell-note">{formatMinutes(row.overtimeMinutes)} overtime</span>
              )}
              {(row || day.shift) && <span className="cell-note">Shift: {row?.shift ?? day.shift!.name}</span>}
            </p>

            {day.punches.length > 0 && (
              <ul className="plain-list">
                {day.punches.map((p) => {
                  if (folded && p === between[0]) {
                    return (
                      <li key={p.time}>
                        <button type="button" className="link-btn" onClick={() => setUnfolded(true)}>
                          {between.length} in between
                        </button>
                        <span className="muted">not counted</span>
                      </li>
                    );
                  }
                  if (folded && p.state === "BETWEEN") return null;
                  return (
                    <li key={p.time}>
                      <span className={p.state === "COUNTED" ? undefined : "struck"}>
                        {formatClock(p.time, { utc: true })}
                        {isNextDay(p.time, date) && <span className="cell-note">next day</span>}
                      </span>
                      <span className="muted">
                        {[p.byHand ? "added by hand" : p.device, PUNCH_NOTES[p.state]].filter(Boolean).join(", ")}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}

            {day.closed ? (
              <p className="muted">{day.closed}.</p>
            ) : (
              <form onSubmit={onSubmit}>
                <CorrectionFields value={value} onChange={setValue} day={day} />
                {isManager && <p className="muted">It counts once an admin has approved it.</p>}
                {error && <div className="error-banner">{error}</div>}
                <div style={{ marginTop: 20, display: "flex", gap: 8 }}>
                  <button className="btn btn-primary" type="submit" disabled={busy}>
                    {busy ? "Saving…" : isManager ? "Send request" : "Save"}
                  </button>
                  <button className="btn" type="button" onClick={onClose}>
                    Close
                  </button>
                </div>
              </form>
            )}

            {day.history.length > 0 && (
              <>
                <h3 style={{ marginTop: 28 }}>History</h3>
                <ul className="corrections">
                  {[...day.history].reverse().map((c) => (
                    <CorrectionItem key={c.id} correction={c}>
                      {!isManager && !day.closed && c.status === "APPROVED" && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busy}
                          onClick={() => run(() => api.takeBackCorrection(companyId, c.id))}
                        >
                          <Undo2 size={13} aria-hidden /> Undo
                        </button>
                      )}
                    </CorrectionItem>
                  ))}
                </ul>
              </>
            )}
          </>
        )}
        {error && (!day || day.date !== date || day.closed) && <div className="error-banner">{error}</div>}
      </div>
    </div>
  );
}
