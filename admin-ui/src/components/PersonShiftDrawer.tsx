import { FormEvent, useEffect, useState } from "react";
import { Trash2 } from "lucide-react";
import { api, ApiError, AttendancePerson } from "../api";
import { formatDateOnly } from "../utils/dateFormat";
import { localDate } from "../utils/attendance";
import type { PersonRef } from "./AttendanceTables";
import IconButton from "./IconButton";

interface Props {
  person: PersonRef;
  onClose: () => void;
  onChanged: () => void;
}

// The select's value for "no longer tracked", which the API stores as null.
const NOT_TRACKED = "none";

export default function PersonShiftDrawer({ person: ref, onClose, onChanged }: Props) {
  const [person, setPerson] = useState<AttendancePerson | null>(null);
  const [shift, setShift] = useState("");
  const [from, setFrom] = useState(localDate(new Date()));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api
      .getAttendancePerson(ref.companyId, ref.pin)
      .then((r) => setPerson(r.person))
      .catch((err) => setError(err instanceof ApiError ? err.message : "Failed to load this person"));
  }, [ref.companyId, ref.pin]);

  async function run(action: () => Promise<{ person: AttendancePerson }>) {
    setError(null);
    setBusy(true);
    try {
      setPerson((await action()).person);
      onChanged();
      return true;
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to save");
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const change = { from, shiftId: shift === NOT_TRACKED ? null : shift };
    if (await run(() => api.addShiftChange(ref.companyId, ref.pin, change))) setShift("");
  }

  const shifts = person?.shifts.filter((s) => s.id !== null) ?? [];
  const defaultShift = person?.shifts.find((s) => s.isDefault);

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-drawer" onClick={(e) => e.stopPropagation()}>
        <h3>
          Shift of {ref.name ?? "PIN"} {ref.name ? `(PIN ${ref.pin})` : ref.pin}
        </h3>
        {error && <div className="error-banner">{error}</div>}

        {person && (
          <>
            <ul className="plain-list">
              <li>
                <span>
                  <strong>{defaultShift?.name}</strong> <span className="muted">from the start (default)</span>
                </span>
              </li>
              {person.changes.map((c) => (
                <li key={c.id}>
                  <span>
                    <strong>{c.shiftName ?? "Not tracked"}</strong>{" "}
                    <span className="muted">from {formatDateOnly(c.from, { utc: true })}</span>
                  </span>
                  <IconButton
                    icon={Trash2}
                    label="Remove this change"
                    variant="danger"
                    disabled={busy}
                    onClick={() => run(() => api.deleteShiftChange(ref.companyId, ref.pin, c.id))}
                  />
                </li>
              ))}
            </ul>

            <form onSubmit={onSubmit}>
              <div className="form-row">
                <div className="field">
                  <label htmlFor="change-shift">Change to</label>
                  <select id="change-shift" value={shift} onChange={(e) => setShift(e.target.value)} required>
                    <option value="" disabled>
                      Choose…
                    </option>
                    {shifts.map((s) => (
                      <option key={s.id} value={s.id!}>
                        {s.name}
                      </option>
                    ))}
                    <option value={NOT_TRACKED}>Not tracked (left, or not staff)</option>
                  </select>
                </div>
                <div className="field">
                  <label htmlFor="change-from">From</label>
                  <input id="change-from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} required />
                </div>
              </div>
              <p className="muted">
                Days before this date stay as they are. For a night shift, use the date it starts in the evening.
                {shifts.length === 0 && " To offer other shifts here, add them in Shifts & rules first."}
              </p>
              <div style={{ marginTop: 20, display: "flex", gap: 8 }}>
                <button className="btn btn-primary" type="submit" disabled={busy}>
                  {busy ? "Saving…" : "Save"}
                </button>
                <button className="btn" type="button" onClick={onClose}>
                  Close
                </button>
              </div>
            </form>
          </>
        )}
      </div>
    </div>
  );
}
