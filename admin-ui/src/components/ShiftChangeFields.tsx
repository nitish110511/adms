import { localDate } from "../utils/attendance";

export interface ShiftChangeValue {
  shift: string;
  from: string;
}

// The select's value for "no longer tracked", which the API stores as null.
const NOT_TRACKED = "none";

export const newShiftChange = (): ShiftChangeValue => ({ shift: "", from: localDate(new Date()) });
export const toApi = ({ shift, from }: ShiftChangeValue) => ({ from, shiftId: shift === NOT_TRACKED ? null : shift });

interface Props {
  shifts: { id: string | null; name: string }[];
  value: ShiftChangeValue;
  onChange: (value: ShiftChangeValue) => void;
}

// Which shift, and from when. Used for one person and for several at once.
export default function ShiftChangeFields({ shifts, value, onChange }: Props) {
  // The starting shift can't be picked until a company has saved its own.
  const saved = shifts.filter((s) => s.id !== null);
  return (
    <>
      <div className="form-row">
        <div className="field">
          <label htmlFor="change-shift">Change to</label>
          <select
            id="change-shift"
            value={value.shift}
            onChange={(e) => onChange({ ...value, shift: e.target.value })}
            required
          >
            <option value="" disabled>
              Choose…
            </option>
            {saved.map((s) => (
              <option key={s.id} value={s.id!}>
                {s.name}
              </option>
            ))}
            <option value={NOT_TRACKED}>Not tracked (left, or not staff)</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="change-from">From</label>
          <input
            id="change-from"
            type="date"
            min="2000-01-01"
            max="2099-12-31"
            value={value.from}
            onChange={(e) => onChange({ ...value, from: e.target.value })}
            required
          />
        </div>
      </div>
      <p className="muted">
        Days before this date stay as they are. For a night shift, use the date it starts in the evening.
        {saved.length === 0 && " To offer other shifts here, add them under Attendance > Shifts & rules first."}
      </p>
    </>
  );
}
