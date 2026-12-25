import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Settings2, X } from "lucide-react";
import {
  api,
  AttendanceQuery,
  AttendanceSettings,
  AttendanceShift,
  AttendanceSummary,
  CompanyOption,
  PersonGroup,
} from "../api";
import { useAuth } from "../context/AuthContext";
import { formatDateOnly } from "../utils/dateFormat";
import { ATTENDANCE_STATUSES, localDate, periods, WEEKDAYS } from "../utils/attendance";
import { AttendanceDaysTable, AttendanceTotalsTable, PersonRef } from "../components/AttendanceTables";
import AttendanceSettingsDrawer from "../components/AttendanceSettingsDrawer";
import DateField from "../components/DateField";
import PersonShiftDrawer from "../components/PersonShiftDrawer";

function describeShift(s: AttendanceShift): string {
  const parts = [`${s.start} to ${s.end}`];
  if (s.breakStart && s.breakEnd) parts.push(`break ${s.breakStart} to ${s.breakEnd}`);
  if (s.weeklyOff.length > 0) parts.push(`${s.weeklyOff.map((d) => WEEKDAYS[d]).join(", ")} off`);
  return parts.join(", ");
}

export default function Attendance() {
  const { user } = useAuth();
  const isSuperAdmin = user?.role === "SUPER_ADMIN";
  const isManager = user?.role === "MANAGER";
  // Filters live in the address, so a view can be bookmarked or sent on.
  const [params, setParams] = useSearchParams();
  const [companies, setCompanies] = useState<CompanyOption[] | null>(null);
  const [settings, setSettings] = useState<AttendanceSettings | null>(null);
  const [groups, setGroups] = useState<PersonGroup[]>([]);
  const [summary, setSummary] = useState<AttendanceSummary | null>(null);
  const [editingRules, setEditingRules] = useState(false);
  const [person, setPerson] = useState<PersonRef | null>(null);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    // A manager has one company and no list to choose from.
    if (isManager) setCompanies([]);
    else api.listCompanyOptions().then((r) => setCompanies(r.companies));
  }, [isManager]);

  const presets = useMemo(() => periods(), []);
  const view = params.get("view") === "totals" ? "totals" : "days";
  const from = params.get("from") || presets[0].from;
  const to = params.get("to") || presets[0].to;
  const status = params.get("status") ?? "";
  const pin = params.get("pin") ?? "";
  const groupId = params.get("groupId") ?? "";
  // With a single company there is nothing to choose.
  const companyId = isManager
    ? user.companyId!
    : params.get("companyId") || (companies?.length === 1 ? companies[0].id : "");
  const company = companies?.find((c) => c.id === companyId);
  const period = presets.find((p) => p.from === from && p.to === to);

  function set(changes: Record<string, string>) {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    setParams(next);
  }

  useEffect(() => {
    setSettings(null);
    setGroups([]);
    if (!companyId) return;
    let stale = false;
    Promise.all([isManager ? null : api.getAttendanceSettings(companyId), api.listGroups(companyId)]).then(
      ([s, g]) => {
        if (stale) return;
        setSettings(s && s.settings);
        setGroups(g.groups);
      },
      // The table shows its own error; the rules button just stays off.
      () => {}
    );
    return () => {
      stale = true;
    };
  }, [companyId, isManager]);

  const filters: AttendanceQuery = {
    companyId: companyId || undefined,
    pin: pin || undefined,
    groupId: groupId || undefined,
    from,
    to,
    status: view === "days" ? status || undefined : undefined,
  };

  const keptSince = summary && localDate(new Date(Date.now() - summary.punchesKeptDays * 24 * 60 * 60 * 1000));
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
    </>
  );
  const tableProps = {
    filters,
    version,
    showCompany: isSuperAdmin && !companyId,
    showGroup: !companyId || groups.length > 0,
    controls,
    onSummary: setSummary,
    onChangeShift: isManager ? undefined : setPerson,
  };

  return (
    <div>
      <div className="toolbar">
        <h2 style={{ margin: 0 }}>Attendance</h2>
        {!isManager && (
          <button
            type="button"
            className="btn"
            disabled={!settings}
            title={settings ? undefined : "Choose a company first"}
            onClick={() => setEditingRules(true)}
          >
            <Settings2 size={14} aria-hidden /> Shifts &amp; rules
          </button>
        )}
      </div>

      <div className="filters">
        {isSuperAdmin && companies && companies.length > 1 && (
          <div className="field">
            <label htmlFor="attendance-company">Company</label>
            <select
              id="attendance-company"
              value={companyId}
              onChange={(e) => set({ companyId: e.target.value, pin: "", groupId: "" })}
            >
              <option value="">All companies</option>
              {companies.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
        )}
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
      {summary && keptSince && from < keptSince && (
        <div className="notice-banner">
          Punches are deleted after {summary.punchesKeptDays} days, so attendance before{" "}
          {formatDateOnly(keptSince, { utc: true })} is missing or incomplete.{" "}
          {isSuperAdmin && <Link to="/settings">Keep punches longer</Link>}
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
        {companies &&
          (view === "totals" ? (
            <AttendanceTotalsTable
              {...tableProps}
              onShowDays={(p) => set({ view: "", status: "", pin: p.pin, companyId: isSuperAdmin ? p.companyId : "" })}
            />
          ) : (
            <AttendanceDaysTable {...tableProps} />
          ))}
      </div>

      {editingRules && settings && (
        <AttendanceSettingsDrawer
          settings={settings}
          companyName={isSuperAdmin ? (company?.name ?? null) : null}
          onClose={() => setEditingRules(false)}
          onSaved={(saved) => {
            setSettings(saved);
            setVersion((v) => v + 1);
          }}
        />
      )}
      {person && (
        <PersonShiftDrawer person={person} onClose={() => setPerson(null)} onChanged={() => setVersion((v) => v + 1)} />
      )}
    </div>
  );
}
