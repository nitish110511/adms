import { AttendanceDayDetail, CorrectionChange, SetResult } from "../api";
import { isNextDay, SET_RESULTS, statusInfo } from "../utils/attendance";
import { formatClock } from "../utils/dateFormat";

// The form's values. Numbers are held as text so they can be cleared while
// typing.
export interface CorrectionValue {
  kind: CorrectionChange["kind"];
  times: string[];
  ignore: string;
  result: SetResult;
  hours: string;
  overtime: string;
  reason: string;
}

export const newCorrection = (): CorrectionValue => ({
  kind: "ADD_PUNCH",
  times: [""],
  ignore: "",
  result: "PRESENT",
  hours: "",
  overtime: "",
  reason: "",
});

const hasHours = (result: SetResult) => result === "PRESENT" || result === "HALF_DAY";

export function toChange(v: CorrectionValue): CorrectionChange {
  if (v.kind === "ADD_PUNCH") return { kind: v.kind, times: v.times.filter(Boolean) };
  if (v.kind === "IGNORE_PUNCH") return { kind: v.kind, time: Number(v.ignore) };
  const number = (text: string) => (hasHours(v.result) && text !== "" ? Number(text) : null);
  return { kind: v.kind, result: v.result, hours: number(v.hours), overtimeHours: number(v.overtime) };
}

const twoDecimals = (n: number) => String(Math.round(n * 100) / 100);

// The hours to start from: those the day already has, or the shift's own.
export function hoursFor(result: SetResult, day: AttendanceDayDetail): Pick<CorrectionValue, "hours" | "overtime"> {
  if (!hasHours(result) || !day.shift) return { hours: "", overtime: "" };
  if (day.row?.status === result && day.row.hours !== null) {
    const { hours, overtimeMinutes } = day.row;
    return { hours: twoDecimals(hours!), overtime: overtimeMinutes ? twoDecimals(overtimeMinutes / 60) : "" };
  }
  return { hours: twoDecimals(result === "HALF_DAY" ? day.shift.hours / 2 : day.shift.hours), overtime: "" };
}

const REASONS = ["Forgot to punch", "The device was off", "Working outside", "Punched by mistake"];

const KINDS: { id: CorrectionValue["kind"]; label: string }[] = [
  { id: "ADD_PUNCH", label: "Add a punch" },
  { id: "IGNORE_PUNCH", label: "Ignore a punch" },
  { id: "SET_RESULT", label: "Set the result" },
];

interface Props {
  value: CorrectionValue;
  onChange: (value: CorrectionValue) => void;
  // The day it is for. Left out when correcting several at once.
  day?: AttendanceDayDetail;
}

// What to change, and why. Used for one day and for several at once.
export default function CorrectionFields({ value, onChange, day }: Props) {
  const set = (part: Partial<CorrectionValue>) => onChange({ ...value, ...part });
  const setTime = (i: number, time: string) => set({ times: value.times.map((t, j) => (j === i ? time : t)) });
  const counted = day?.punches.filter((p) => p.device !== null && p.state === "COUNTED") ?? [];

  function fallsOnNextDay(clock: string): boolean {
    if (!day || !clock) return false;
    const time = Date.parse(`${day.date}T${clock}Z`);
    return time < day.start;
  }

  return (
    <>
      <div className="segmented" role="group" aria-label="What to change">
        {KINDS.filter((k) => k.id !== "IGNORE_PUNCH" || counted.length > 0).map((k) => (
          <button
            key={k.id}
            type="button"
            className={value.kind === k.id ? "active" : ""}
            aria-pressed={value.kind === k.id}
            onClick={() =>
              set({ kind: k.id, ...(k.id === "SET_RESULT" && day && !value.hours ? hoursFor(value.result, day) : {}) })
            }
          >
            {k.label}
          </button>
        ))}
      </div>

      <div style={{ marginTop: 14 }}>
        {value.kind === "ADD_PUNCH" && (
          <div className="field">
            <label htmlFor="correction-time-0">{value.times.length > 1 ? "Times" : "Time"}</label>
            <div className="time-list">
              {value.times.map((time, i) => (
                <span key={i}>
                  <input
                    id={`correction-time-${i}`}
                    aria-label="Time of the punch"
                    type="time"
                    value={time}
                    onChange={(e) => setTime(i, e.target.value)}
                    required={i === 0}
                  />
                  {fallsOnNextDay(time) && <span className="cell-note">next day</span>}
                </span>
              ))}
              {value.times.length < 4 && (
                <button type="button" className="link-btn" onClick={() => set({ times: [...value.times, ""] })}>
                  Add another
                </button>
              )}
            </div>
          </div>
        )}

        {value.kind === "IGNORE_PUNCH" && (
          <div className="field">
            <label htmlFor="correction-ignore">Punch</label>
            <select
              id="correction-ignore"
              value={value.ignore}
              onChange={(e) => set({ ignore: e.target.value })}
              required
            >
              <option value="" disabled>
                Choose…
              </option>
              {counted.map((p) => (
                <option key={p.time} value={p.time}>
                  {formatClock(p.time, { utc: true })}
                  {isNextDay(p.time, day!.date) ? " the next day" : ""}, {p.device}
                </option>
              ))}
            </select>
          </div>
        )}

        {value.kind === "SET_RESULT" && (
          <>
            <div className="form-row">
              <div className="field">
                <label htmlFor="correction-result">Result</label>
                <select
                  id="correction-result"
                  value={value.result}
                  onChange={(e) => {
                    const result = e.target.value as SetResult;
                    set({ result, ...(day ? hoursFor(result, day) : {}) });
                  }}
                >
                  {SET_RESULTS.map((r) => (
                    <option key={r} value={r}>
                      {statusInfo(r).label}
                    </option>
                  ))}
                </select>
              </div>
              {day && hasHours(value.result) && (
                <>
                  <div className="field narrow">
                    <label htmlFor="correction-hours">Hours</label>
                    <input
                      id="correction-hours"
                      type="number"
                      min={0}
                      max={24}
                      step={0.01}
                      value={value.hours}
                      onChange={(e) => set({ hours: e.target.value })}
                      required
                    />
                  </div>
                  <div className="field narrow">
                    <label htmlFor="correction-overtime">Of which overtime</label>
                    <input
                      id="correction-overtime"
                      type="number"
                      min={0}
                      max={24}
                      step={0.01}
                      placeholder="0"
                      value={value.overtime}
                      onChange={(e) => set({ overtime: e.target.value })}
                    />
                  </div>
                </>
              )}
            </div>
            {!day && hasHours(value.result) && (
              <p className="muted" style={{ marginTop: 0 }}>
                Everyone gets the hours of their own shift.
              </p>
            )}
          </>
        )}
      </div>

      <div className="field">
        <label htmlFor="correction-reason">Reason</label>
        <input
          id="correction-reason"
          list="correction-reasons"
          value={value.reason}
          maxLength={200}
          onChange={(e) => set({ reason: e.target.value })}
          required
        />
        <datalist id="correction-reasons">
          {REASONS.map((r) => (
            <option key={r} value={r} />
          ))}
        </datalist>
      </div>
    </>
  );
}
