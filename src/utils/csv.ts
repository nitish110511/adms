type Cell = string | number | null;

// The columns of a download: each heading with its value.
export type CsvColumns<T> = [string, (row: T) => Cell][];

function csvCell(value: Cell): string {
  let text = value === null ? "" : String(value);
  // A name typed on a device must not run as a formula in the spreadsheet.
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv<T>(columns: CsvColumns<T>, rows: T[]): string {
  const lines = [columns.map(([heading]) => heading), ...rows.map((row) => columns.map(([, value]) => value(row)))];
  // The mark at the start tells Excel the names are UTF-8.
  return `\uFEFF${lines.map((line) => line.map(csvCell).join(",")).join("\r\n")}\r\n`;
}
