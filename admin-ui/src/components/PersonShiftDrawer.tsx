import { FormEvent, useEffect, useState } from "react";
import { Trash2 } from "lucide-react";
import { api, ApiError, AttendancePerson } from "../api";
import { formatDateOnly } from "../utils/dateFormat";
import type { PersonRef } from "./AttendanceTables";
import IconButton from "./IconButton";
import ShiftChangeFields, { newShiftChange, toApi } from "./ShiftChangeFields";

interface Props {
  companyId: string;
  person: PersonRef;
  onClose: () => void;
  onChanged: () => void;
}

export default function PersonShiftDrawer({ companyId, person: ref, onClose, onChanged }: Props) {
  const [person, setPerson] = useState<AttendancePerson | null>(null);
  const [change, setChange] = useState(newShiftChange);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api
      .getAttendancePerson(companyId, ref.pin)
      .then((r) => setPerson(r.person))
      .catch((err) => setError(err instanceof ApiError ? err.message : "Failed to load this person"));
  }, [companyId, ref.pin]);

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
    if (await run(() => api.addShiftChange(companyId, ref.pin, toApi(change)))) setChange(newShiftChange());
  }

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
                    onClick={() => run(() => api.deleteShiftChange(companyId, ref.pin, c.id))}
                  />
                </li>
              ))}
            </ul>

            <form onSubmit={onSubmit}>
              <ShiftChangeFields shifts={person.shifts} value={change} onChange={setChange} />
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
