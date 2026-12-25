import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { CalendarClock, Pencil, RefreshCw, UserPlus, Users } from "lucide-react";
import { api, ApiError, AttendanceShift, CompanyOption, ListedPerson, PeopleList, PersonGroup } from "../api";
import BulkPeopleDrawer, { BulkAction } from "../components/BulkPeopleDrawer";
import DataTable, { Column } from "../components/DataTable";
import GroupsDrawer from "../components/GroupsDrawer";
import IconButton from "../components/IconButton";
import PersonDrawer from "../components/PersonDrawer";
import PersonShiftDrawer from "../components/PersonShiftDrawer";
import { useDataTable } from "../hooks/useDataTable";
import { useSelection } from "../hooks/useSelection";
import { formatDateTime } from "../utils/dateFormat";
import { deviceState, LEVELS } from "../utils/people";

const POLL_MS = 5000;
const names = (devices: { label: string }[]) => devices.map((d) => d.label).join(" and ");

export default function People() {
  const [params, setParams] = useSearchParams();
  const [companies, setCompanies] = useState<CompanyOption[] | null>(null);
  const [groups, setGroups] = useState<PersonGroup[]>([]);
  const [shifts, setShifts] = useState<AttendanceShift[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [editing, setEditing] = useState<ListedPerson | "new" | null>(null);
  const [changingShift, setChangingShift] = useState<ListedPerson | null>(null);
  const [editingGroups, setEditingGroups] = useState(false);
  const [bulk, setBulk] = useState<BulkAction | null>(null);
  const { selected, toggle, toggleAll, clear } = useSelection();

  useEffect(() => {
    api.listCompanyOptions().then((r) => setCompanies(r.companies));
  }, []);

  // People belong to one company, so there is always exactly one chosen.
  const companyId = params.get("companyId") || companies?.[0]?.id || "";
  const groupId = params.get("groupId") ?? "";
  const level = params.get("level") ?? "";

  const [list, setList] = useState<PeopleList | null>(null);
  const query = useRef<Parameters<typeof api.listPeople>[0] | null>(null);
  const table = useDataTable<ListedPerson>({
    fetcher: async (q) => {
      query.current = { ...q, companyId, groupId: groupId || undefined, level: level || undefined };
      const fresh = await api.listPeople(query.current);
      setList(fresh);
      return { rows: fresh.people, total: fresh.total };
    },
    defaultSort: { sortBy: "pin", sortDir: "asc" },
    deps: [companyId, groupId, level],
    enabled: companyId !== "",
    errorMessage: "Failed to load people",
  });

  useEffect(() => {
    setGroups([]);
    setShifts([]);
    setMessage(null);
    clear();
    if (!companyId) return;
    let stale = false;
    Promise.all([api.listGroups(companyId), api.getAttendanceSettings(companyId)]).then(
      ([g, s]) => {
        if (stale) return;
        setGroups(g.groups);
        setShifts(s.settings.shifts);
      },
      // The table shows its own error.
      () => {}
    );
    return () => {
      stale = true;
    };
  }, [companyId, clear]);

  const devices = list?.devices ?? [];
  const unread = devices.filter((d) => d.people === "UNREAD");
  const loading = devices.filter((d) => d.people === "LOADING");
  const unlisted = devices.filter((d) => d.people === "UNLISTED");

  // While a device still has to answer, look now and then, and redraw only if
  // something changed.
  const waiting =
    loading.length > 0 || list?.people.some((p) => p.devices.some((d) => d.sync && d.sync.state !== "REFUSED"));
  const { reload } = table;
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(async () => {
      const fresh = await api.listPeople(query.current!).catch(() => null);
      if (fresh && JSON.stringify(fresh) !== JSON.stringify(list)) reload();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [waiting, list, reload]);

  function setFilter(key: string, value: string) {
    const next = new URLSearchParams(key === "companyId" ? undefined : params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next);
  }

  async function loadFromDevices() {
    setActionError(null);
    try {
      await api.loadPeople(companyId);
      reload();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : "Failed to ask the devices");
    }
  }

  function onSaved(text: string | null) {
    setMessage(text);
    clear();
    reload();
    api.listGroups(companyId).then((r) => setGroups(r.groups));
  }

  const columns: Column<ListedPerson>[] = [
    { key: "pin", header: "PIN", sortable: true, render: (p) => p.pin },
    {
      key: "name",
      header: "Name",
      render: (p) => (
        <>
          {p.name ?? <span className="muted">—</span>}
          {p.level === "MANAGER" && <span className="cell-note">Manager</span>}
        </>
      ),
    },
    { key: "group", header: "Group", render: (p) => p.group?.name ?? <span className="muted">—</span> },
    { key: "shift", header: "Shift", render: (p) => p.shift ?? <span className="muted">Not tracked</span> },
    {
      key: "devices",
      header: "On devices",
      render: (p) => (
        <span className="badge-list">
          {p.devices.length === 0 && <span className="muted">—</span>}
          {p.devices.map((d) => {
            const { badge, note, hint } = deviceState(d);
            return (
              <span key={d.id} className={`badge ${badge}`} title={hint}>
                {devices.find((x) => x.id === d.id)?.label}
                {note && `: ${note}`}
              </span>
            );
          })}
        </span>
      ),
    },
    {
      key: "lastPunch",
      header: "Last punch",
      render: (p) =>
        p.lastPunch === null ? <span className="muted">—</span> : formatDateTime(new Date(p.lastPunch), { utc: true }),
    },
    {
      key: "actions",
      header: "",
      cellClassName: "actions-cell",
      render: (p) => (
        <>
          <IconButton icon={Pencil} label="Edit" onClick={() => setEditing(p)} />
          <IconButton icon={CalendarClock} label="Change shift" onClick={() => setChangingShift(p)} />
        </>
      ),
    },
  ];

  const error = actionError ?? table.error;
  const none = selected.size === 0;

  return (
    <div>
      <div className="toolbar">
        <h2 style={{ margin: 0 }}>People</h2>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button type="button" className="btn" disabled={!list} onClick={() => setEditingGroups(true)}>
            <Users size={14} aria-hidden /> Groups
          </button>
          <button
            type="button"
            className="btn"
            disabled={devices.length === 0 || loading.length > 0}
            title="Asks every device of this company for the people it has"
            onClick={loadFromDevices}
          >
            <RefreshCw size={14} aria-hidden /> Load from device
          </button>
          <button type="button" className="btn btn-primary" disabled={!list} onClick={() => setEditing("new")}>
            <UserPlus size={14} aria-hidden /> Add person
          </button>
        </div>
      </div>

      <div className="filters">
        {companies && companies.length > 1 && (
          <div className="field">
            <label htmlFor="people-company">Company</label>
            <select id="people-company" value={companyId} onChange={(e) => setFilter("companyId", e.target.value)}>
              {companies.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="field">
          <label htmlFor="people-group">Group</label>
          <select id="people-group" value={groupId} onChange={(e) => setFilter("groupId", e.target.value)}>
            <option value="">All</option>
            {groups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
            <option value="none">No group</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="people-level">Level</label>
          <select id="people-level" value={level} onChange={(e) => setFilter("level", e.target.value)}>
            <option value="">All</option>
            {LEVELS.map((l) => (
              <option key={l.id} value={l.id}>
                {l.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {error && <div className="error-banner">{error}</div>}
      {message && <div className="notice-banner">{message}</div>}
      {unread.length > 0 && (
        <div className="notice-banner">
          ADMS doesn't know yet who is on {names(unread)}, so nobody can be sent there.{" "}
          <button type="button" className="link-btn" onClick={loadFromDevices}>
            Read the people on {unread.length === 1 ? "it" : "them"} now
          </button>
        </div>
      )}
      {loading.length > 0 && (
        <div className="notice-banner">
          Waiting for {names(loading)} to list {loading.length === 1 ? "its" : "their"} people. This usually takes a
          minute, once {loading.length === 1 ? "it is" : "they are"} online.
        </div>
      )}

      {unlisted.length > 0 && (
        <div className="notice-banner">
          {names(unlisted)} didn't list anyone when asked. If there are people on it, check that a PIN is free there
          before you send someone new.{" "}
          <button type="button" className="link-btn" onClick={loadFromDevices}>
            Ask again
          </button>
        </div>
      )}

      <div className="card">
        <DataTable
          columns={columns}
          rows={table.rows}
          rowKey={(p) => p.pin}
          loading={table.loading}
          sort={table.sort}
          onSort={table.toggleSort}
          page={table.page}
          pageSize={table.pageSize}
          total={table.total}
          onPageChange={table.setPage}
          onPageSizeChange={table.setPageSize}
          emptyMessage="Nobody here yet. Add someone, or load the people your devices already have."
          searchValue={table.searchInput}
          onSearchChange={table.setSearchInput}
          searchPlaceholder="Search PIN, name or group…"
          selection={{ selected, toggle, toggleAll }}
          toolbar={
            <>
              <button type="button" className="btn" disabled={none} onClick={() => setBulk("group")}>
                Set group
              </button>
              <button type="button" className="btn" disabled={none} onClick={() => setBulk("shift")}>
                Change shift
              </button>
              <button type="button" className="btn" disabled={none} onClick={() => setBulk("send")}>
                Send to device
              </button>
              {!none && <span className="muted">{selected.size} selected</span>}
            </>
          }
        />
      </div>

      {editing && list && (
        <PersonDrawer
          companyId={companyId}
          person={editing === "new" ? null : editing}
          nextPin={list.nextPin}
          devices={devices}
          groups={groups}
          shifts={shifts}
          onClose={() => setEditing(null)}
          onSaved={onSaved}
        />
      )}
      {changingShift && (
        <PersonShiftDrawer person={changingShift} onClose={() => setChangingShift(null)} onChanged={reload} />
      )}
      {editingGroups && (
        <GroupsDrawer
          companyId={companyId}
          groups={groups}
          onClose={() => setEditingGroups(false)}
          onSaved={(saved) => {
            setGroups(saved);
            reload();
          }}
        />
      )}
      {bulk && (
        <BulkPeopleDrawer
          action={bulk}
          companyId={companyId}
          pins={Array.from(selected)}
          groups={groups}
          shifts={shifts}
          devices={devices}
          onClose={() => setBulk(null)}
          onSaved={onSaved}
        />
      )}
    </div>
  );
}
