import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Inbox, Lock, Settings2, X } from "lucide-react";
import {
  api,
  AttendanceDay,
  AttendanceQuery,
  AttendanceSettings,
  AttendanceShift,
  AttendanceSummary,
  PersonGroup,
} from "../api";
import { useAuth } from "../context/AuthContext";
import { formatDateOnly } from "../utils/dateFormat";
import { ATTENDANCE_STATUSES, formatMonth, monthsBetween, periods, WEEKDAYS } from "../utils/attendance";
import { AttendanceDaysTable, AttendanceTotalsTable, parseDayId, PersonRef } from "../components/AttendanceTables";
import AttendanceSettingsDrawer from "../components/AttendanceSettingsDrawer";
import BulkCorrectionDrawer from "../components/BulkCorrectionDrawer";
import type { PageCompany } from "../components/CompanyPage";
import DateField from "../components/DateField";
import DayDrawer from "../components/DayDrawer";
import MonthsDrawer from "../components/MonthsDrawer";
import PersonShiftDrawer from "../components/PersonShiftDrawer";
import RequestsDrawer from "../components/RequestsDrawer";
import { useSelection } from "../hooks/useSelection";

// A month can be locked from the 2nd of the next. With fewer days than this,
// its first punches would be gone by then, or soon after.
const SAFE_DAYS = 45;

function describeShift(s: AttendanceShift): string {
  const parts = [`${s.start} to ${s.end}`];
  if (s.breakStart && s.breakEnd) parts.push(`break ${s.breakStart} to ${s.breakEnd}`);
  if (s.weeklyOff.length > 0) parts.push(`${s.weeklyOff.map((d) => WEEKDAYS[d]).join(", ")} off`);
  return parts.join(", ");
}

export default function Attendance({ company }: { company: PageCompany }) {
  const companyId = company.id;
  const { user } = useAuth();
  const isSuperAdmin = user?.role === "SUPER_ADMIN";
  const isManager = user?.role === "MANAGER";
  // Filters live in the address, so a view can be bookmarked or sent on.
  const [params, setParams] = useSearchParams();
  const [settings, setSettings] = useState<AttendanceSettings | null>(null);
  const [groups, setGroups] = useState<PersonGroup[]>([]);
  const [summary, setSummary] = useState<AttendanceSummary | null>(null);
  const [editingRules, setEditingRules] = useState(false);
  const [person, setPerson] = useState<PersonRef | null>(null);
  const [correcting, setCorrecting] = useState<AttendanceDay | null>(null);
  const [correctingSelected, setCorrectingSelected] = useState<{ pin: string; date: string }[] | null>(null);
  const [showingRequests, setShowingRequests] = useState(false);
  const [lockingMonths, setLockingMonths] = useState(false);
  const [version, setVersion] = useState(0);
  const { selected, toggle, toggleAll, clear } = useSelection();

  const presets = useMemo(() => periods(), []);
  const view = params.get("view") === "totals" ? "totals" : "days";
  const from = params.get("from") || presets[0].from;
  const to = params.get("to") || presets[0].to;
  const status = params.get("status") ?? "";
  const pin = params.get("pin") ?? "";
  const groupId = params.get("groupId") ?? "";
  const period = presets.find((p) => p.from === from && p.to === to);

  const reload = () => setVersion((v) => v + 1);

  function set(changes: Record<string, string>) {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    setParams(next);
  }

  useEffect(() => {
    Promise.all([isManager ? null : api.getAttendanceSettings(companyId), api.listGroups(companyId)]).then(
      ([s, g]) => {
        setSettings(s && s.settings);
        setGroups(g.groups);
      },
      // The table shows its own error; the rules button just stays off.
      () => {}
    );
  }, [companyId, isManager]);

  const filters: AttendanceQuery = {
    companyId,
    pin: pin || undefined,
    groupId: groupId || undefined,
    from,
    to,
    status: view === "days" ? status || undefined : undefined,
  };

  // Rows a filter hides must not be corrected along with the ones in view.
  const shownRows = JSON.stringify([filters, view]);
  useEffect(clear, [shownRows, clear]);

  const locks = summary?.locks ?? [];
  const lockedMonths = locks.map((l) => l.month);
  const latePunches = locks.reduce((sum, l) => sum + l.latePunches, 0);
  // Days whose punches are gone, unless a lock kept their attendance.
  const deletedTo = summary?.punchesDeletedTo;
  const incomplete =
    deletedTo &&
    from <= deletedTo &&
    monthsBetween(from, to < deletedTo ? to : deletedTo).some((m) => !lockedMonths.includes(m));
  const counts = summary ? ATTENDANCE_STATUSES.filter((s) => summary.counts[s.id] > 0) : [];
  const defaultShift = settings?.shifts.find((s) => s.isDefault);

  const controls = (
    <>
      <div className="segmented" role="group" aria-label="View">
        <button
          type="button"
          className={view === "days" ? "active" : ""}
          aria-pressed={view === "days"}
          onClick={() => set({ view: "" })}
        >
          Day by day
        </button>
        <button
          type="button"
          className={view === "totals" ? "active" : ""}
          aria-pressed={view === "totals"}
          onClick={() => set({ view: "totals" })}
        >
          Totals per person
        </button>
      </div>
      {pin && (
        <span className="filter-chip">
          Only PIN {pin}
          <button type="button" aria-label="Show everyone" onClick={() => set({ pin: "" })}>
            <X size={14} />
          </button>
        </span>
      )}
      {selected.size > 0 && (
        <button type="button" className="btn" onClick={() => setCorrectingSelected(Array.from(selected, parseDayId))}>
          {isManager ? "Request a correction" : "Correct"} for {selected.size} selected
        </button>
      )}
    </>
  );
  const tableProps = {
    filters,
    version,
    showGroup: groups.length > 0,
    controls,
    onSummary: setSummary,
    onChangeShift: isManager ? undefined : setPerson,
  };

  return (
    <div>
      <div className="toolbar">
        <h2 style={{ margin: 0 }}>Attendance</h2>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button type="button" className="btn" onClick={() => setShowingRequests(true)}>
            <Inbox size={14} aria-hidden /> Requests
            {summary && summary.waiting > 0 && <span className="count">{summary.waiting}</span>}
          </button>
          {!isManager && (
            <>
              <button type="button" className="btn" onClick={() => setLockingMonths(true)}>
                <Lock size={14} aria-hidden /> Lock months
              </button>
              <button type="button" className="btn" disabled={!settings} onClick={() => setEditingRules(true)}>
                <Settings2 size={14} aria-hidden /> Shifts &amp; rules
              </button>
            </>
          )}
        </div>
      </div>

      <div className="filters">
        <div className="field">
          <label htmlFor="attendance-period">Period</label>
          <select
            id="attendance-period"
            value={period?.id ?? ""}
            onChange={(e) => {
              const chosen = presets.find((p) => p.id === e.target.value);
              if (chosen) set({ from: chosen.from, to: chosen.to });
            }}
          >
            {!period && <option value="">Chosen dates</option>}
            {presets.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
        </div>
        <DateField id="attendance-from" label="From" value={from} onChange={(date) => set({ from: date })} />
        <DateField id="attendance-to" label="To" value={to} onChange={(date) => set({ to: date })} />
        {groups.length > (isManager ? 1 : 0) && (
          <div className="field">
            <label htmlFor="attendance-group">Group</label>
            <select id="attendance-group" value={groupId} onChange={(e) => set({ groupId: e.target.value })}>
              <option value="">All</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
              {!isManager && <option value="none">No group</option>}
            </select>
          </div>
        )}
        {view === "days" && (
          <div className="field">
            <label htmlFor="attendance-status">Result</label>
            <select id="attendance-status" value={status} onChange={(e) => set({ status: e.target.value })}>
              <option value="">All</option>
              {ATTENDANCE_STATUSES.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
              <option value="CORRECTED">Corrected by hand</option>
              <option value="WAITING">Request waiting</option>
            </select>
          </div>
        )}
      </div>

      {settings && !settings.saved && defaultShift && (
        <div className="notice-banner">
          These results use starting values: {describeShift(defaultShift)}.{" "}
          <button type="button" className="link-btn" onClick={() => setEditingRules(true)}>
            Set your own shifts
          </button>
        </div>
      )}
      {locks.length > 0 && (
        <div className="info-banner">
          {lockedMonths.map(formatMonth).join(", ")} {locks.length === 1 ? "is" : "are"} locked, so{" "}
          {locks.length === 1 ? "its" : "their"} figures no longer change.
          {!isManager && latePunches > 0 && (
            <>
              {" "}
              {latePunches === 1 ? "One punch" : `${latePunches} punches`} arrived after that and{" "}
              {latePunches === 1 ? "isn't" : "aren't"} included.{" "}
              <button type="button" className="link-btn" onClick={() => setLockingMonths(true)}>
                See locked months
              </button>
            </>
          )}
        </div>
      )}
      {incomplete && (
        <div className="notice-banner">
          Punches up to {formatDateOnly(deletedTo, { utc: true })} have been deleted. Attendance until then is missing
          or incomplete.
        </div>
      )}
      {summary && !isManager && summary.punchesKeptDays < SAFE_DAYS && (
        <div className="notice-banner">
          Punches are deleted after {summary.punchesKeptDays} days. That can be before their month is locked, and its
          attendance would be lost.{" "}
          {isSuperAdmin ? <Link to="/settings">Keep punches longer</Link> : "Ask your super admin to keep them longer."}
        </div>
      )}

      {counts.length > 0 && (
        <div className="stats">
          {counts.map((s) => (
            <div className="stat" key={s.id} title={s.hint}>
              <strong>{summary!.counts[s.id]}</strong>
              <span>{s.label}</span>
            </div>
          ))}
        </div>
      )}

      <div className="card">
        {view === "totals" ? (
          <AttendanceTotalsTable {...tableProps} onShowDays={(p) => set({ view: "", status: "", pin: p.pin })} />
        ) : (
          <AttendanceDaysTable
            {...tableProps}
            selection={{ selected, toggle, toggleAll }}
            correctLabel={isManager ? "Request a correction" : "Correct"}
            lockedMonths={lockedMonths}
            onOpen={setCorrecting}
          />
        )}
      </div>

      {editingRules && settings && (
        <AttendanceSettingsDrawer
          settings={settings}
          companyName={company.name!}
          onClose={() => setEditingRules(false)}
          onSaved={(saved) => {
            setSettings(saved);
            reload();
          }}
        />
      )}
      {person && (
        <PersonShiftDrawer companyId={companyId} person={person} onClose={() => setPerson(null)} onChanged={reload} />
      )}
      {correcting && (
        <DayDrawer
          companyId={companyId}
          person={correcting}
          date={correcting.date}
          isManager={isManager}
          onClose={() => setCorrecting(null)}
          onChanged={reload}
        />
      )}
      {correctingSelected && (
        <BulkCorrectionDrawer
          companyId={companyId}
          days={correctingSelected}
          isManager={isManager}
          onClose={() => setCorrectingSelected(null)}
          onSaved={() => {
            clear();
            reload();
          }}
        />
      )}
      {lockingMonths && (
        <MonthsDrawer
          companyId={companyId}
          companyName={company.name!}
          onClose={() => setLockingMonths(false)}
          onChanged={reload}
        />
      )}
      {showingRequests && (
        <RequestsDrawer companyId={companyId} onClose={() => setShowingRequests(false)} onChanged={reload} />
      )}
    </div>
  );
}
