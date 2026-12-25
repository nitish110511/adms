import { ReactNode, useRef, useState } from "react";
import { CalendarClock, Download, List } from "lucide-react";
import { api, AttendanceDay, AttendanceQuery, AttendanceSummary, AttendanceTotals } from "../api";
import { SortState, useDataTable } from "../hooks/useDataTable";
import { formatClock, formatDateOnly } from "../utils/dateFormat";
import { formatMinutes, statusInfo, weekdayOf } from "../utils/attendance";
import DataTable, { Column } from "./DataTable";
import IconButton from "./IconButton";

export interface PersonRef {
  companyId: string;
  pin: string;
  name: string | null;
}

interface Props {
  filters: AttendanceQuery;
  // Bumped by the page to reload after a rule or shift change.
  version: number;
  showCompany: boolean;
  showGroup: boolean;
  // View switch and person filter, shown beside the search box.
  controls: ReactNode;
  onSummary: (summary: AttendanceSummary) => void;
  // Left out for managers, who can only look.
  onChangeShift?: (person: PersonRef) => void;
}

// What the two tables share: loading, the summary above them, and a download
// link that follows the current search and sort.
function AttendanceTable<T extends PersonRef>({
  view,
  load,
  defaultSort,
  columns,
  rowKey,
  filters,
  version,
  controls,
  onSummary,
}: Pick<Props, "filters" | "version" | "controls" | "onSummary"> & {
  view: "days" | "totals";
  load: (query: AttendanceQuery) => Promise<{ rows: T[]; total: number; summary: AttendanceSummary }>;
  defaultSort: SortState;
  columns: Column<T>[];
  rowKey: (row: T) => string;
}) {
  const [shown, setShown] = useState<AttendanceQuery>(filters);
  const latest = useRef(0);
  const table = useDataTable<T>({
    fetcher: async (q) => {
      const id = ++latest.current;
      setShown({ ...filters, sortBy: q.sortBy, sortDir: q.sortDir, search: q.search });
      const { rows, total, summary } = await load({ ...filters, ...q });
      // A slow answer to an older question must not replace a newer one.
      if (id === latest.current) onSummary(summary);
      return { rows, total };
    },
    defaultSort,
    deps: [filters, version],
    errorMessage: "Failed to load attendance",
  });

  return (
    <div className={view === "totals" ? "wrap-headers" : undefined}>
      {table.error && <div className="error-banner">{table.error}</div>}
      <DataTable
        columns={columns}
        rows={table.rows}
        rowKey={rowKey}
        loading={table.loading}
        sort={table.sort}
        onSort={table.toggleSort}
        page={table.page}
        pageSize={table.pageSize}
        total={table.total}
        onPageChange={table.setPage}
        onPageSizeChange={table.setPageSize}
        emptyMessage="No attendance for these filters. People appear here after their first punch."
        searchValue={table.searchInput}
        onSearchChange={table.setSearchInput}
        searchPlaceholder="Search PIN or name…"
        toolbar={
          <>
            {controls}
            <a className="btn toolbar-end" href={api.attendanceExportUrl(view, shown)}>
              <Download size={14} aria-hidden /> Download for Excel
            </a>
          </>
        }
      />
    </div>
  );
}

const time = (ms: number) => formatClock(ms, { utc: true });

function personColumns<
  T extends PersonRef & { companyName: string; group: string | null; level: string; shift: string },
>({ showCompany, showGroup }: Pick<Props, "showCompany" | "showGroup">, shiftTitle?: string): Column<T>[] {
  return [
    { key: "pin", header: "PIN", sortable: true, render: (r) => r.pin },
    {
      key: "name",
      header: "Name",
      render: (r) => (
        <>
          {r.name ?? <span className="muted">—</span>}
          {r.level === "MANAGER" && <span className="cell-note">Manager</span>}
        </>
      ),
    },
    ...(showGroup
      ? [{ key: "group", header: "Group", render: (r: T) => r.group ?? <span className="muted">—</span> }]
      : []),
    ...(showCompany ? [{ key: "company", header: "Company", render: (r: T) => r.companyName }] : []),
    { key: "shift", header: "Shift", title: shiftTitle, render: (r) => r.shift },
  ];
}

// One row per person per day.
export function AttendanceDaysTable({ showCompany, showGroup, onChangeShift, ...rest }: Props) {
  const columns: Column<AttendanceDay>[] = [
    {
      key: "date",
      header: "Date",
      sortable: true,
      render: (d) => `${weekdayOf(d.date)} ${formatDateOnly(d.date, { utc: true })}`,
    },
    ...personColumns<AttendanceDay>({ showCompany, showGroup }),
    {
      key: "in",
      header: "In",
      cellClassName: "num",
      render: (d) => (
        <>
          {d.firstIn !== null && time(d.firstIn)}
          {d.lateMinutes !== null && <span className="cell-note warn">{formatMinutes(d.lateMinutes)} late</span>}
        </>
      ),
    },
    {
      key: "out",
      header: "Out",
      cellClassName: "num",
      render: (d) => (
        <>
          {d.lastOut !== null && time(d.lastOut)}
          {d.lastOut !== null && new Date(d.lastOut).toISOString().slice(0, 10) > d.date && (
            <span className="cell-note">next day</span>
          )}
          {d.earlyMinutes !== null && <span className="cell-note warn">{formatMinutes(d.earlyMinutes)} early</span>}
        </>
      ),
    },
    {
      key: "hours",
      header: "Hours",
      title: "Time between each in and out, without the break",
      cellClassName: "num",
      render: (d) => (
        <>
          {d.hours !== null && d.hours.toFixed(2)}
          {d.overtimeMinutes !== null && <span className="cell-note">{formatMinutes(d.overtimeMinutes)} overtime</span>}
        </>
      ),
    },
    {
      key: "status",
      header: "Result",
      render: (d) => {
        const info = statusInfo(d.status);
        return (
          <>
            <span className={`badge ${info.badge}`} title={info.hint}>
              {info.label}
            </span>
            {d.status === "HOLIDAY" && <span className="cell-note">{d.holidayName}</span>}
            {d.dayOff !== null && d.punches.length > 0 && (
              <span className="cell-note">on a {d.dayOff === "HOLIDAY" ? "holiday" : "weekly off"}</span>
            )}
          </>
        );
      },
    },
    {
      key: "punches",
      header: "All punches",
      cellClassName: "num",
      render: (d) => <span className="muted">{d.punches.map(time).join(" · ")}</span>,
    },
    ...(onChangeShift
      ? [
          {
            key: "actions",
            header: "",
            cellClassName: "actions-cell",
            render: (d: AttendanceDay) => (
              <IconButton icon={CalendarClock} label="Change shift" onClick={() => onChangeShift(d)} />
            ),
          },
        ]
      : []),
  ];

  return (
    <AttendanceTable
      {...rest}
      view="days"
      load={async (q) => {
        const { days, total, ...summary } = await api.listAttendanceDays(q);
        return { rows: days, total, summary };
      }}
      defaultSort={{ sortBy: "date", sortDir: "desc" }}
      columns={columns}
      rowKey={(d) => `${d.companyId} ${d.pin} ${d.date}`}
    />
  );
}

// One row per person, added up over the chosen dates.
export function AttendanceTotalsTable({
  showCompany,
  showGroup,
  onChangeShift,
  onShowDays,
  ...rest
}: Props & { onShowDays: (person: PersonRef) => void }) {
  type NumberKey = {
    [K in keyof AttendanceTotals]: AttendanceTotals[K] extends number ? K : never;
  }[keyof AttendanceTotals];
  const number = (key: NumberKey, header: string, title: string, digits = 0): Column<AttendanceTotals> => ({
    key,
    header,
    title,
    cellClassName: "num",
    render: (t) => (t[key] === 0 ? <span className="muted">0</span> : t[key].toFixed(digits)),
  });

  const columns: Column<AttendanceTotals>[] = [
    ...personColumns<AttendanceTotals>({ showCompany, showGroup }, "Their shift on the last of these days"),
    number("present", "Present", "Days with the hours of a full day"),
    number("halfDay", "Half day", "Days with the hours of a half day"),
    number("shortDay", "Short day", "Days they came in for less than a half day"),
    number("absent", "Absent", "Working days with no punches"),
    number("missingPunch", "Missing punch", "Days with an odd number of punches. Their hours aren't counted."),
    number("daysOff", "Days off", "Weekly offs and holidays without work"),
    number("workedOnDayOff", "Worked on day off", "Weekly offs and holidays with punches"),
    number("lateDays", "Late", "Days they came in late"),
    number("earlyDays", "Early", "Days they left early"),
    number("overtimeHours", "Overtime (h)", "Hours beyond the shift, on working days", 2),
    number("hours", "Hours", "Hours worked, without breaks", 2),
    {
      key: "actions",
      header: "",
      cellClassName: "actions-cell",
      render: (t) => (
        <>
          <IconButton icon={List} label="See days" onClick={() => onShowDays(t)} />
          {onChangeShift && <IconButton icon={CalendarClock} label="Change shift" onClick={() => onChangeShift(t)} />}
        </>
      ),
    },
  ];

  return (
    <AttendanceTable
      {...rest}
      view="totals"
      load={async (q) => {
        const { totals, total, ...summary } = await api.listAttendanceTotals(q);
        return { rows: totals, total, summary };
      }}
      defaultSort={{ sortBy: "pin", sortDir: "asc" }}
      columns={columns}
      rowKey={(t) => `${t.companyId} ${t.pin}`}
    />
  );
}
