import { FormEvent, useEffect, useMemo, useState } from "react";
import { api, ApiError, ImportCheck, ImportList, PeopleDevice, PlannedLine } from "../api";
import { localDate } from "../utils/attendance";
import { findColumns, IMPORT_FIELDS, ImportColumns, linesOf } from "../utils/importColumns";
import { describeSkipped } from "../utils/people";
import { ReadError, readFile, readText, Sheet } from "../utils/readTable";
import type { PageCompany } from "./CompanyPage";
import DeviceChoice from "./DeviceChoice";

interface Props {
  company: PageCompany;
  devices: PeopleDevice[];
  onClose: () => void;
  // What was done, and what the admin should know about it, if anything.
  onSaved: (message: string | null, done: string) => void;
}

// The same limit as the server's.
const MAX_LINES = 2000;

const people = (count: number) => (count === 1 ? "1 person" : `${count} people`);
const label = (field: string) => IMPORT_FIELDS.find((f) => f.id === field)!.label;

// "RAVI K" and "Ravi Kumar" can be the same person. Without a word in common, the
// PIN is more likely to be someone else's.
const words = (name: string) => name.toLowerCase().split(/[\s.]+/);
const isSomeoneElse = (from: string | null, to: string | null) =>
  from !== null && !words(from).some((word) => words(to ?? "").includes(word));

// What one row of the list does.
function Outcome({ plan: { isNew, changes, problems } }: { plan: PlannedLine }) {
  if (problems.length > 0) {
    return (
      <>
        {problems.map((p) => (
          <div className="error-text" key={p}>
            {p.replace(/\.$/, "")}.
          </div>
        ))}
      </>
    );
  }
  if (isNew) {
    const given = changes.filter((c) => c.field !== "name").map((c) => c.to);
    return (
      <>
        <span className="badge badge-delivered">New</span> {given.join(" · ")}
      </>
    );
  }
  return (
    <>
      {changes.map(({ field, from, to }) => (
        <div key={field}>
          {label(field)}: <span className="muted">{from ?? "none"} →</span> {to ?? "none"}
        </div>
      ))}
    </>
  );
}

// Adds and updates people from a spreadsheet. First a file or pasted rows, then
// a look at what they would change, and only then is anything saved.
export default function ImportPeopleDrawer({ company, devices, onClose, onSaved }: Props) {
  // The name of the file, and the sheets in it.
  const [source, setSource] = useState("");
  const [sheets, setSheets] = useState<Sheet[]>([]);
  const [sheet, setSheet] = useState(0);
  const [pasted, setPasted] = useState("");
  // Only once the admin has picked other columns than the ones found.
  const [picked, setPicked] = useState<ImportColumns | null>(null);
  const [shiftsFrom, setShiftsFrom] = useState(() => localDate(new Date()));
  const [freePins, setFreePins] = useState(false);
  // What was sent, with the number of each row in the file, and the answer.
  const [checked, setChecked] = useState<{ list: ImportList; numbers: number[]; plan: ImportCheck } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [deviceIds, setDeviceIds] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const table = useMemo(() => (sheets[sheet] ? findColumns(sheets[sheet].rows) : null), [sheets, sheet]);
  const columns = picked ?? table?.columns;
  const rows = useMemo(() => (table && columns ? linesOf(table.rows, columns) : []), [table, columns]);
  const tooMany = rows.length > MAX_LINES;
  // A list without a PIN column has no other way.
  const noPins = columns?.pin === null;
  const withoutPin = noPins ? 0 : rows.filter(({ line }) => !line.pin.trim() && line.name.trim()).length;

  useEffect(() => {
    setChecked(null);
    if (rows.length === 0 || tooMany || !shiftsFrom) return;
    let latest = true;
    const list = { lines: rows.map((r) => r.line), shiftsFrom, freePins: noPins || freePins };
    api.checkImport(company.id, list).then(
      (plan) => latest && setChecked({ list, numbers: rows.map((r) => r.number), plan }),
      (err) => latest && setError(err instanceof ApiError ? err.message : "Failed to check the list")
    );
    return () => {
      latest = false;
    };
  }, [company.id, rows, tooMany, shiftsFrom, noPins, freePins, attempt]);

  function open(name: string, found: Sheet[]) {
    setError(null);
    setPicked(null);
    setSource(name);
    setSheets(found);
    // Of several sheets, the one that looks like a list of people.
    setSheet(
      Math.max(
        0,
        found.findIndex((s) => findColumns(s.rows).named)
      )
    );
  }

  function openText(text: string) {
    const found = readText(text);
    if (found.length > 0) open("Pasted rows", [{ name: "", rows: found }]);
  }

  async function onFile(file: File | undefined) {
    if (!file) return;
    setError(null);
    try {
      open(file.name, await readFile(file));
    } catch (err) {
      setError(err instanceof ReadError ? err.message : "Failed to read this file");
    }
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!checked) return;
    setError(null);
    setSaving(true);
    try {
      const result = await api.importPeople(company.id, checked.list, checked.plan.key, deviceIds);
      onSaved(describeSkipped(result.sent), `Import finished: ${result.added} added, ${result.changed} changed.`);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to import the list");
      setSaving(false);
      // Show how it looks now.
      if (err instanceof ApiError && err.status === 409) setAttempt((n) => n + 1);
    }
  }

  const planned = (checked?.plan.lines ?? []).map((plan, i) => ({ plan, number: checked!.numbers[i] }));
  const wrong = planned.filter(({ plan }) => plan.problems.length > 0);
  const right = planned.filter(({ plan }) => plan.problems.length === 0);
  const added = right.filter(({ plan }) => plan.isNew);
  const changed = right.filter(({ plan }) => !plan.isNew && plan.changes.length > 0);
  const same = right.length - added.length - changed.length;
  const renamed = changed.filter(({ plan }) => plan.changes.some((c) => c.field === "name"));
  const replaced = renamed.filter(({ plan }) =>
    plan.changes.some((c) => c.field === "name" && isSomeoneElse(c.from, c.to))
  );
  const total = added.length + changed.length;

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-drawer wide" onClick={(e) => e.stopPropagation()}>
        <h3>Import people into {company.name}</h3>
        {!table && (
          <>
            <p className="muted">
              For a list in Excel or another spreadsheet, with the columns PIN, Name, Group, Level and Shift in any
              order. Without a PIN column, everyone gets the next free PIN.{" "}
              <a href={api.peopleExportUrl({ companyId: company.id })}>Download the current list</a> to see how it
              looks, or to change it and import it again.
            </p>
            <div className="field">
              <label htmlFor="import-file">Excel file (.xlsx) or CSV file</label>
              <input
                id="import-file"
                type="file"
                accept=".xlsx,.csv,.tsv,.txt"
                onChange={(e) => {
                  onFile(e.target.files?.[0]);
                  // So that the same file can be chosen again once it is put right.
                  e.target.value = "";
                }}
              />
            </div>
            <div className="field">
              <label htmlFor="import-text">Or copy the rows in your spreadsheet and paste them here</label>
              <textarea
                id="import-text"
                rows={5}
                value={pasted}
                placeholder={"PIN\tName\tGroup\n12\tRavi Kumar\tFurnace"}
                onChange={(e) => setPasted(e.target.value)}
                onPaste={(e) => {
                  const text = e.clipboardData.getData("text/plain");
                  if (pasted !== "" || readText(text).length === 0) return;
                  e.preventDefault();
                  openText(text);
                }}
              />
            </div>
            {error && <div className="error-banner">{error}</div>}
            <div style={{ marginTop: 20, display: "flex", gap: 8 }}>
              {pasted.trim() && (
                <button className="btn btn-primary" type="button" onClick={() => openText(pasted)}>
                  Continue
                </button>
              )}
              <button className="btn" type="button" onClick={onClose}>
                Cancel
              </button>
            </div>
          </>
        )}

        {table && columns && (
          <form onSubmit={onSubmit}>
            <p>
              <strong>{source}</strong>{" "}
              <button type="button" className="link-btn" onClick={() => setSheets([])}>
                Choose another list
              </button>
            </p>
            {sheets.length > 1 && (
              <div className="field">
                <label htmlFor="import-sheet">Sheet</label>
                <select
                  id="import-sheet"
                  value={sheet}
                  onChange={(e) => {
                    setSheet(Number(e.target.value));
                    setPicked(null);
                    setError(null);
                  }}
                >
                  {sheets.map((s, i) => (
                    <option key={i} value={i}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <p className="muted">Which column holds what? Empty cells and columns that aren't chosen change nothing.</p>
            <div className="form-row import-columns">
              {IMPORT_FIELDS.map((f) => (
                <div className="field" key={f.id}>
                  <label htmlFor={`import-${f.id}`}>{f.label}</label>
                  <select
                    id={`import-${f.id}`}
                    value={columns[f.id] ?? ""}
                    onChange={(e) => {
                      setError(null);
                      setPicked({ ...columns, [f.id]: e.target.value === "" ? null : Number(e.target.value) });
                    }}
                  >
                    <option value="">Not in the list</option>
                    {table.headings.map((heading, i) => (
                      <option key={i} value={i}>
                        {heading}
                      </option>
                    ))}
                  </select>
                </div>
              ))}
            </div>
            {columns.shift !== null && (
              <div className="field import-from">
                <label htmlFor="import-from">Shifts in the list count from</label>
                <input
                  id="import-from"
                  type="date"
                  min="2000-01-01"
                  max="2099-12-31"
                  value={shiftsFrom}
                  onChange={(e) => {
                    setError(null);
                    setShiftsFrom(e.target.value);
                  }}
                  required
                />
              </div>
            )}

            {withoutPin > 0 && (
              <div className="field">
                <label className="check-row">
                  <input type="checkbox" checked={freePins} onChange={(e) => setFreePins(e.target.checked)} />
                  Give the {people(withoutPin)} without a PIN the next free {withoutPin === 1 ? "one" : "ones"}
                </label>
              </div>
            )}

            {tooMany && (
              <div className="error-banner">
                This list has {rows.length} people. Import at most {MAX_LINES} at a time.
              </div>
            )}
            {rows.length === 0 && <div className="notice-banner">There is nobody in this list.</div>}
            {rows.length > 0 && !tooMany && !checked && !error && <p className="muted">Checking the list…</p>}

            {checked && (
              <>
                <div className="stats">
                  <div className="stat">
                    <strong>{added.length}</strong>
                    <span>New</span>
                  </div>
                  <div className="stat">
                    <strong>{changed.length}</strong>
                    <span>Changed</span>
                  </div>
                  <div className="stat">
                    <strong>{same}</strong>
                    <span>Already like this</span>
                  </div>
                  <div className="stat">
                    <strong className={wrong.length > 0 ? "error-text" : undefined}>{wrong.length}</strong>
                    <span>With a problem</span>
                  </div>
                </div>
                {replaced.length > 0 && (
                  <div className="notice-banner">
                    {people(replaced.length)} here would get a completely different name. Check that the PINs in your
                    list are the ones on the device.
                  </div>
                )}
                {wrong.length > 0 && (
                  <p className="muted">
                    Rows with a problem are left out. Put them right in your list and import it again: everyone else
                    then stays as they are.
                  </p>
                )}
                {checked.plan.newGroups.length > 0 && (
                  <p className="muted">New groups: {checked.plan.newGroups.join(", ")}</p>
                )}
                {wrong.length + total > 0 && (
                  <div className="table-wrap import-rows">
                    <table>
                      <thead>
                        <tr>
                          <th>Row</th>
                          <th>PIN</th>
                          <th>Name</th>
                          <th>What changes</th>
                        </tr>
                      </thead>
                      <tbody>
                        {[...wrong, ...planned.filter((p) => added.includes(p) || changed.includes(p))].map(
                          ({ plan, number }) => (
                            <tr key={number}>
                              <td className="muted">{number}</td>
                              <td>{plan.pin ?? "—"}</td>
                              <td>{plan.name ?? "—"}</td>
                              <td>
                                <Outcome plan={plan} />
                              </td>
                            </tr>
                          )
                        )}
                      </tbody>
                    </table>
                  </div>
                )}
                {added.length + renamed.length > 0 && devices.length > 0 && (
                  <div className="field" style={{ marginTop: 16 }}>
                    <label>Send new people and new names to</label>
                    <DeviceChoice devices={devices} chosen={deviceIds} onChange={setDeviceIds} />
                    <p className="muted">New people still need their face scanned on the device.</p>
                  </div>
                )}
              </>
            )}

            {error && <div className="error-banner">{error}</div>}
            <div style={{ marginTop: 20, display: "flex", gap: 8 }}>
              <button className="btn btn-primary" type="submit" disabled={saving || total === 0}>
                {saving ? "Importing…" : checked && total === 0 ? "Nothing to import" : `Import ${people(total)}`}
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
