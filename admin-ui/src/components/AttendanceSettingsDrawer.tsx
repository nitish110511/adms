import { FormEvent, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { api, ApiError, AttendanceSettings, AttendanceShift } from "../api";
import { localDate, WEEKDAYS } from "../utils/attendance";
import IconButton from "./IconButton";

interface Props {
  settings: AttendanceSettings;
  companyName: string;
  onClose: () => void;
  onSaved: (settings: AttendanceSettings) => void;
}

// Number inputs are held as text so they can be cleared while typing. The
// key only tells unsaved shifts apart on screen.
type ShiftForm = Omit<AttendanceShift, "fullDayHours" | "halfDayHours" | "graceMinutes"> & {
  key: number;
  fullDayHours: string;
  halfDayHours: string;
  graceMinutes: string;
};

let nextKey = 1;
const toForm = (s: AttendanceShift): ShiftForm => ({
  ...s,
  key: nextKey++,
  fullDayHours: String(s.fullDayHours),
  halfDayHours: String(s.halfDayHours),
  graceMinutes: String(s.graceMinutes),
});

const NEW_SHIFT: AttendanceShift = {
  id: null,
  name: "",
  start: "19:00",
  end: "07:00",
  breakStart: null,
  breakEnd: null,
  fullDayHours: 11,
  halfDayHours: 6,
  graceMinutes: 10,
  weeklyOff: [0],
  firstLastOnly: false,
  isDefault: false,
};

// A company's shifts, holidays and repeat-punch rule, saved together.
export default function AttendanceSettingsDrawer({ settings, companyName, onClose, onSaved }: Props) {
  const [shifts, setShifts] = useState<ShiftForm[]>(() => settings.shifts.map(toForm));
  const [repeatMinutes, setRepeatMinutes] = useState(String(settings.repeatMinutes));
  const [holidays, setHolidays] = useState(settings.holidays);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const change = (key: number, part: Partial<ShiftForm>) =>
    setShifts((all) => all.map((s) => (s.key === key ? { ...s, ...part } : s)));

  // People on a new shift most likely walk past the same device.
  const addShift = () =>
    setShifts((all) => [
      ...all,
      toForm({ ...NEW_SHIFT, firstLastOnly: all.some((s) => s.isDefault && s.firstLastOnly) }),
    ]);

  function removeShift(shift: ShiftForm) {
    const inUse = shift.id !== null;
    if (
      inUse &&
      !confirm(`Remove "${shift.name}"? People on it go back to the shift they had before, for past days too.`)
    )
      return;
    setShifts((all) => all.filter((s) => s.key !== shift.key));
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      const { settings: saved } = await api.updateAttendanceSettings({
        companyId: settings.companyId,
        repeatMinutes: Number(repeatMinutes),
        holidays,
        shifts: shifts.map(({ key: _key, ...s }) => ({
          ...s,
          breakStart: s.breakStart || null,
          breakEnd: s.breakEnd || null,
          fullDayHours: Number(s.fullDayHours),
          halfDayHours: Number(s.halfDayHours),
          graceMinutes: Number(s.graceMinutes),
        })),
      });
      onSaved(saved);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to save");
      setSaving(false);
    }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-drawer" onClick={(e) => e.stopPropagation()}>
        <h3>Shifts &amp; rules of {companyName}</h3>
        <p className="muted">
          Changes here apply to past days too, except in locked months. To move one person to another shift from a date,
          use Change shift in their row instead.
        </p>
        <form onSubmit={onSubmit}>
          {shifts.map((s) => {
            const id = (field: string) => `shift-${s.key}-${field}`;
            return (
              <div className="shift-block" key={s.key}>
                <div className="shift-block-head">
                  <label className="check-row">
                    <input
                      type="radio"
                      name="default-shift"
                      style={{ width: "auto" }}
                      checked={s.isDefault}
                      onChange={() => setShifts((all) => all.map((x) => ({ ...x, isDefault: x.key === s.key })))}
                    />
                    Default shift
                  </label>
                  {!s.isDefault && (
                    <IconButton icon={Trash2} label="Remove shift" variant="danger" onClick={() => removeShift(s)} />
                  )}
                </div>
                <div className="field">
                  <label htmlFor={id("name")}>Name</label>
                  <input
                    id={id("name")}
                    value={s.name}
                    maxLength={50}
                    placeholder="e.g. Night shift"
                    onChange={(e) => change(s.key, { name: e.target.value })}
                    required
                  />
                </div>
                <div className="form-row">
                  <div className="field">
                    <label htmlFor={id("start")}>Starts</label>
                    <input
                      id={id("start")}
                      type="time"
                      value={s.start}
                      onChange={(e) => change(s.key, { start: e.target.value })}
                      required
                    />
                  </div>
                  <div className="field">
                    <label htmlFor={id("end")}>Ends{s.start && s.end && s.end <= s.start ? " (next day)" : ""}</label>
                    <input
                      id={id("end")}
                      type="time"
                      value={s.end}
                      onChange={(e) => change(s.key, { end: e.target.value })}
                      required
                    />
                  </div>
                </div>
                <div className="form-row">
                  <div className="field">
                    <label htmlFor={id("break-start")}>Unpaid break from</label>
                    <input
                      id={id("break-start")}
                      type="time"
                      value={s.breakStart ?? ""}
                      onChange={(e) => change(s.key, { breakStart: e.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor={id("break-end")}>to</label>
                    <input
                      id={id("break-end")}
                      type="time"
                      value={s.breakEnd ?? ""}
                      onChange={(e) => change(s.key, { breakEnd: e.target.value })}
                    />
                  </div>
                </div>
                <div className="form-row">
                  <div className="field">
                    <label htmlFor={id("full")}>Full day (hours)</label>
                    <input
                      id={id("full")}
                      type="number"
                      min={0.25}
                      max={24}
                      step={0.25}
                      value={s.fullDayHours}
                      onChange={(e) => change(s.key, { fullDayHours: e.target.value })}
                      required
                    />
                  </div>
                  <div className="field">
                    <label htmlFor={id("half")}>Half day (hours)</label>
                    <input
                      id={id("half")}
                      type="number"
                      min={0.25}
                      max={24}
                      step={0.25}
                      value={s.halfDayHours}
                      onChange={(e) => change(s.key, { halfDayHours: e.target.value })}
                      required
                    />
                  </div>
                  <div className="field">
                    <label htmlFor={id("grace")} title="Late, early and overtime up to this many minutes are ignored">
                      Grace (minutes)
                    </label>
                    <input
                      id={id("grace")}
                      type="number"
                      min={0}
                      max={240}
                      step={1}
                      value={s.graceMinutes}
                      onChange={(e) => change(s.key, { graceMinutes: e.target.value })}
                      required
                    />
                  </div>
                </div>
                <div className="field">
                  <label>Weekly off</label>
                  <div className="weekday-row">
                    {WEEKDAYS.map((day, i) => (
                      <label className="check-row" key={day}>
                        <input
                          type="checkbox"
                          checked={s.weeklyOff.includes(i)}
                          onChange={(e) =>
                            change(s.key, {
                              weeklyOff: e.target.checked ? [...s.weeklyOff, i] : s.weeklyOff.filter((d) => d !== i),
                            })
                          }
                        />
                        {day}
                      </label>
                    ))}
                  </div>
                </div>
                <div className="field">
                  <label htmlFor={id("punches")}>Punches that count</label>
                  <select
                    id={id("punches")}
                    value={s.firstLastOnly ? "ends" : "all"}
                    onChange={(e) => change(s.key, { firstLastOnly: e.target.value === "ends" })}
                  >
                    <option value="all">Every in and out</option>
                    <option value="ends">Only the first and last of the day</option>
                  </select>
                  {s.firstLastOnly && (
                    <p className="muted">
                      Passing the device during work then changes nothing. Leaving and coming back doesn't show either,
                      and passing it after work counts as leaving later.
                    </p>
                  )}
                </div>
              </div>
            );
          })}
          <button type="button" className="btn btn-sm" onClick={addShift}>
            <Plus size={14} aria-hidden /> Add shift
          </button>

          <h3 style={{ marginTop: 24 }}>Holidays</h3>
          {holidays.length === 0 && <p className="muted">None yet. A holiday applies to every shift.</p>}
          {holidays.map((h, i) => {
            const update = (part: Partial<typeof h>) =>
              setHolidays((all) => all.map((x, j) => (j === i ? { ...x, ...part } : x)));
            return (
              <div className="line-item" key={i}>
                <input
                  type="date"
                  aria-label="Holiday date"
                  value={h.date}
                  onChange={(e) => update({ date: e.target.value })}
                  required
                />
                <input
                  aria-label="Holiday name"
                  value={h.name}
                  maxLength={60}
                  placeholder="e.g. Diwali"
                  onChange={(e) => update({ name: e.target.value })}
                  required
                />
                <IconButton
                  icon={Trash2}
                  label="Remove holiday"
                  variant="danger"
                  onClick={() => setHolidays((all) => all.filter((_, j) => j !== i))}
                />
              </div>
            );
          })}
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setHolidays((all) => [...all, { date: localDate(new Date()), name: "" }])}
          >
            <Plus size={14} aria-hidden /> Add holiday
          </button>

          <div className="field" style={{ marginTop: 24 }}>
            <label htmlFor="repeat-minutes">Ignore a second punch within (minutes)</label>
            <input
              id="repeat-minutes"
              type="number"
              min={0}
              max={60}
              step={1}
              value={repeatMinutes}
              onChange={(e) => setRepeatMinutes(e.target.value)}
              required
            />
          </div>

          {error && <div className="error-banner">{error}</div>}
          <div style={{ marginTop: 20, display: "flex", gap: 8 }}>
            <button className="btn btn-primary" type="submit" disabled={saving}>
              {saving ? "Saving…" : "Save"}
            </button>
            <button className="btn" type="button" onClick={onClose}>
              Cancel
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
