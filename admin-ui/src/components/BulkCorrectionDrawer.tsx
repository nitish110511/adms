import { FormEvent, useState } from "react";
import { api, ApiError, CorrectionRefusal } from "../api";
import { formatDay } from "../utils/attendance";
import CorrectionFields, { newCorrection, toChange } from "./CorrectionFields";

interface Props {
  companyId: string;
  days: { pin: string; date: string }[];
  // Managers send requests; an admin's corrections apply at once.
  isManager: boolean;
  onClose: () => void;
  onSaved: () => void;
}

// The same correction for several days or people, for instance after the device
// was off.
export default function BulkCorrectionDrawer({ companyId, days, isManager, onClose, onSaved }: Props) {
  const [value, setValue] = useState(newCorrection);
  const [refused, setRefused] = useState<CorrectionRefusal[]>([]);
  const [saved, setSaved] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const result = await api.addCorrections(companyId, { days, reason: value.reason, change: toChange(value) });
      onSaved();
      if (result.refused.length === 0) return onClose();
      setSaved(result.saved);
      setRefused(result.refused);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to save");
    }
    setBusy(false);
  }

  // Who it is for, by day, to check before saving.
  const byDate = new Map<string, string[]>();
  for (const { pin, date } of days) byDate.set(date, [...(byDate.get(date) ?? []), pin]);

  const count = `${days.length} ${days.length === 1 ? "day" : "days"}`;

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-drawer" onClick={(e) => e.stopPropagation()}>
        <h3>{isManager ? `Request a correction for ${count}` : `Correct ${count}`}</h3>
        {saved !== null ? (
          <>
            <p>
              {isManager ? "Requested" : "Saved"} for {saved}. These stayed as they were:
            </p>
            <ul className="corrections">
              {refused.map((r) => (
                <li className="correction" key={`${r.pin} ${r.date}`}>
                  <strong>
                    {r.name ?? `PIN ${r.pin}`}, {formatDay(r.date)}
                  </strong>
                  <div className="muted">{r.problem}</div>
                </li>
              ))}
            </ul>
            <button className="btn" type="button" onClick={onClose}>
              Close
            </button>
          </>
        ) : (
          <form onSubmit={onSubmit}>
            <p className="muted chosen-days">
              {Array.from(byDate, ([date, pins]) => (
                <span key={date}>
                  {formatDay(date)}: PIN {pins.join(", ")}
                </span>
              ))}
            </p>
            <CorrectionFields value={value} onChange={setValue} />
            {isManager && <p className="muted">It counts once an admin has approved it.</p>}
            {error && <div className="error-banner">{error}</div>}
            <div style={{ marginTop: 20, display: "flex", gap: 8 }}>
              <button className="btn btn-primary" type="submit" disabled={busy}>
                {busy ? "Saving…" : isManager ? "Send request" : "Save"}
              </button>
              <button className="btn" type="button" onClick={onClose}>
                Cancel
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
