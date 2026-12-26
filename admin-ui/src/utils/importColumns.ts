import type { ImportLine } from "../api";
import type { TableRow } from "./readTable";

// Which columns of a spreadsheet hold what the import can use.

type Field = keyof ImportLine;
export type ImportColumns = Record<Field, number | null>;

// What lists call these columns, the clearest first. "No." comes last, because it
// is often just a running number.
const PIN_HEADINGS =
  "pin pinno userid employeeid empid employeecode empcode employeeno empno staffid staffno staffcode " +
  "workerid workerno tokenno token badgeno enrollid enrollno acno code id no";
const FIELDS: { id: Field; label: string; headings: string }[] = [
  { id: "pin", label: "PIN", headings: PIN_HEADINGS },
  {
    id: "name",
    label: "Name",
    headings: "name fullname employeename empname workername staffname personname username",
  },
  {
    id: "group",
    label: "Group",
    headings: "group groupname department departmentname dept deptname team crew section",
  },
  { id: "level", label: "Level", headings: "level" },
  { id: "shift", label: "Shift", headings: "shift shiftname" },
];
export const IMPORT_FIELDS: { id: Field; label: string }[] = FIELDS;

export interface ImportTable {
  // Whether the list says itself what its columns are.
  named: boolean;
  // One for every column, to choose from.
  headings: string[];
  rows: TableRow[];
  columns: ImportColumns;
}

// "Emp. Number" is "empno".
const plain = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "")
    .replace(/number$/, "no");

// "C" for the third column.
const letters = (column: number): string =>
  (column < 26 ? "" : letters(Math.floor(column / 26) - 1)) + String.fromCharCode(65 + (column % 26));

const fromEntries = (find: (field: (typeof FIELDS)[number]) => number) =>
  Object.fromEntries(FIELDS.map((f) => [f.id, find(f) < 0 ? null : find(f)])) as ImportColumns;

function columnsNamedIn(row: TableRow): ImportColumns {
  const names = row.cells.map(plain);
  return fromEntries(({ headings }) => {
    const heading = headings.split(" ").find((h) => names.includes(h));
    return heading ? names.indexOf(heading) : -1;
  });
}

// Takes the first row that names a PIN or name column as the headings, so a title
// above them doesn't matter. Without one, goes by what is in the columns.
export function findColumns(rows: TableRow[]): ImportTable {
  const width = Math.max(...rows.map((r) => r.cells.length));
  const all = Array.from({ length: width }, (_, column) => column);
  const at = rows.slice(0, 10).findIndex((row) => {
    const { pin, name } = columnsNamedIn(row);
    return pin !== null || name !== null;
  });
  if (at >= 0) {
    return {
      named: true,
      headings: all.map((c) => rows[at].cells[c]?.trim() || `Column ${letters(c)}`),
      rows: rows.slice(at + 1),
      columns: columnsNamedIn(rows[at]),
    };
  }
  const texts = all.map((c) => rows.map((r) => (r.cells[c] ?? "").trim()).filter(Boolean));
  const numbers = texts.findIndex((t) => t.length > 0 && t.every((text) => /^\d+(\.0+)?$/.test(text)));
  const names = texts.findIndex((t) => t.some((text) => /\p{L}/u.test(text)));
  return {
    named: false,
    headings: all.map((c) => `Column ${letters(c)}${texts[c][0] ? ` (${texts[c][0].slice(0, 20)})` : ""}`),
    rows,
    columns: fromEntries(({ id }) => (id === "pin" ? numbers : id === "name" ? names : -1)),
  };
}

// The rows as the API wants them, each with its number in the file. Rows without
// anything in the chosen columns are left out.
export function linesOf(rows: TableRow[], columns: ImportColumns): { number: number; line: ImportLine }[] {
  return rows
    .map(({ number, cells }) => {
      // Nothing that can be used is longer than this.
      const cell = ({ id }: { id: Field }) => (columns[id] === null ? "" : (cells[columns[id]!] ?? "").slice(0, 200));
      return { number, line: Object.fromEntries(FIELDS.map((f) => [f.id, cell(f)])) as unknown as ImportLine };
    })
    .filter(({ line }) => Object.values(line).some((text) => text.trim() !== ""));
}
