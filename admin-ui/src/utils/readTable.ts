// Reads the rows of a spreadsheet: an Excel file (.xlsx), a CSV file, or cells
// copied in a spreadsheet and pasted. All of it happens in the browser, so the
// server only ever sees plain rows.

export interface TableRow {
  // Its number in the file, for messages.
  number: number;
  cells: string[];
}

export interface Sheet {
  name: string;
  rows: TableRow[];
}

// With a message for whoever chose the file.
export class ReadError extends Error {}

const withContent = (rows: TableRow[]) => rows.filter((r) => r.cells.some((c) => c.trim() !== ""));

// ---- Text ----

// The separator is a tab in pasted cells, and a comma or semicolon in CSV files,
// depending on the country set in Windows. The right one splits most lines into
// the same number of cells, and into more of them than a comma in the names.
function separatorOf(text: string): string {
  const lines = text.split(/\r\n?|\n/, 20).map((line) => line.replace(/"[^"]*"/g, ""));
  if (lines.some((line) => line.includes("\t"))) return "\t";
  const score = (separator: string) => {
    const counts = lines.map((line) => line.split(separator).length - 1).filter((n) => n > 0);
    const alike = (n: number) => counts.filter((other) => other === n).length;
    return Math.max(0, ...counts.map((n) => alike(n) * 1000 + n));
  };
  return score(";") > score(",") ? ";" : ",";
}

export function readText(text: string): TableRow[] {
  // Excel accepts, and some programs write, a first line that names the separator.
  const named = /^sep=(.)(?:\r\n?|\n)/i.exec(text);
  const separator = named ? named[1] : separatorOf(text);
  const rows: TableRow[] = [{ number: named ? 2 : 1, cells: [""] }];
  let row = rows[0];
  let quoted = false;
  for (let i = named ? named[0].length : 0; i < text.length; i++) {
    const char = text[i];
    const last = row.cells.length - 1;
    if (quoted) {
      if (char !== '"') row.cells[last] += char;
      else if (text[i + 1] === '"') row.cells[last] += text[++i];
      else quoted = false;
    } else if (char === '"' && row.cells[last] === "") quoted = true;
    else if (char === separator) row.cells.push("");
    else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[i + 1] === "\n") i++;
      rows.push((row = { number: row.number + 1, cells: [""] }));
    } else row.cells[last] += char;
  }
  return withContent(rows);
}

// Excel saves CSV as UTF-8, as "Unicode text" (UTF-16), or in the old code page
// of Windows, where only names without accents survive a wrong guess.
function decode(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

// ---- Excel ----
// An .xlsx file is a zip of XML files. Only the few parts needed for the text
// of the cells are read, so no library has to come along.

async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// Gives the text of a file in the zip, or "" if it isn't there.
function openZip(bytes: Uint8Array): (name: string) => Promise<string> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = (from: number, length: number) => new TextDecoder().decode(bytes.subarray(from, from + length));
  let end = bytes.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error("no directory in the zip");
  const files = new Map<string, () => Promise<Uint8Array>>();
  let at = view.getUint32(end + 16, true);
  for (let left = view.getUint16(end + 10, true); left > 0; left--) {
    const method = view.getUint16(at + 10, true);
    const size = view.getUint32(at + 20, true);
    const nameLength = view.getUint16(at + 28, true);
    const header = view.getUint32(at + 42, true);
    files.set(text(at + 46, nameLength).toLowerCase(), async () => {
      const start = header + 30 + view.getUint16(header + 26, true) + view.getUint16(header + 28, true);
      const data = bytes.subarray(start, start + size);
      return method === 0 ? data : inflate(data);
    });
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  return async (name) => new TextDecoder().decode(await files.get(name.toLowerCase())?.());
}

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
const unescape = (text: string) =>
  text
    .replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (all, hex, decimal, name) =>
      hex || decimal ? String.fromCodePoint(hex ? parseInt(hex, 16) : Number(decimal)) : (ENTITIES[name] ?? all)
    )
    // How Excel writes characters that XML can't hold.
    .replace(/_x([0-9A-F]{4})_/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));

// The elements with this name, whatever prefix the program used for its names.
function* elements(xml: string, name: string): Generator<{ attribute: (key: string) => string | null; inner: string }> {
  const pattern = `<(?:\\w+:)?${name}(\\s[^>]*?)?(?:/>|>([\\s\\S]*?)</(?:\\w+:)?${name}>)`;
  for (const [, attributes = "", inner = ""] of xml.matchAll(new RegExp(pattern, "g"))) {
    const attribute = (key: string) => {
      const found = new RegExp(`\\s(?:\\w+:)?${key}="([^"]*)"`).exec(attributes);
      return found && unescape(found[1]);
    };
    yield { attribute, inner };
  }
}

// The text in a cell or shared string. It can be in several pieces with their
// own formatting; <rPh> is only a reading aid for Japanese.
const textIn = (xml: string) =>
  Array.from(elements(xml.replace(/<(\w+:)?rPh[\s>][\s\S]*?<\/(\w+:)?rPh>/g, ""), "t"), (t) => unescape(t.inner)).join(
    ""
  );

// "C" is the third column.
const columnNumber = (cell: string) =>
  Array.from(cell.replace(/\d+$/, "")).reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0);

function readSheet(xml: string, shared: string[]): TableRow[] {
  const rows: TableRow[] = [];
  let number = 0;
  for (const row of elements(xml, "row")) {
    number = Number(row.attribute("r") ?? number + 1);
    const cells: string[] = [];
    for (const cell of elements(row.inner, "c")) {
      const place = cell.attribute("r");
      const column = place ? columnNumber(place) - 1 : cells.length;
      const type = cell.attribute("t");
      const [value] = Array.from(elements(cell.inner, "v"), (v) => unescape(v.inner));
      while (cells.length < column) cells.push("");
      if (type === "s") cells[column] = shared[Number(value)] ?? "";
      else if (type === "inlineStr") cells[column] = textIn(cell.inner);
      else if (type === "b") cells[column] = value === "1" ? "TRUE" : "FALSE";
      // 1.2E8 and 120000000 are the same number.
      else if (type === null || type === "n") cells[column] = value ? String(Number(value)) : "";
      else cells[column] = value ?? "";
    }
    rows.push({ number, cells });
  }
  return withContent(rows);
}

async function readExcel(bytes: Uint8Array): Promise<Sheet[]> {
  const read = openZip(bytes);
  const shared = Array.from(elements(await read("xl/sharedStrings.xml"), "si"), (si) => textIn(si.inner));
  const targets = new Map(
    Array.from(elements(await read("xl/_rels/workbook.xml.rels"), "Relationship"), (r) => [
      r.attribute("Id"),
      r.attribute("Target") ?? "",
    ])
  );
  const sheets: Sheet[] = [];
  for (const sheet of elements(await read("xl/workbook.xml"), "sheet")) {
    if (sheet.attribute("state")?.toLowerCase().includes("hidden")) continue;
    const target = targets.get(sheet.attribute("id")) ?? "";
    const xml = await read(target.startsWith("/") ? target.slice(1) : `xl/${target}`);
    sheets.push({ name: sheet.attribute("name") ?? "", rows: readSheet(xml, shared) });
  }
  return sheets;
}

const startsWith = (bytes: Uint8Array, start: number[]) => start.every((byte, i) => bytes[i] === byte);

// The sheets that have something in them.
export async function readFile(file: File): Promise<Sheet[]> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (startsWith(bytes, [0xd0, 0xcf, 0x11, 0xe0])) {
    throw new ReadError(
      "This is an old Excel file (.xls) or one with a password. Open it in Excel and save it as an Excel workbook (.xlsx) without a password."
    );
  }
  let sheets: Sheet[];
  if (startsWith(bytes, [0x50, 0x4b])) {
    sheets = await readExcel(bytes).catch(() => []);
    if (sheets.length === 0) {
      throw new ReadError(
        "This file can't be read as an Excel workbook. Save it as CSV, or copy the rows and paste them."
      );
    }
  } else {
    sheets = [{ name: file.name, rows: readText(decode(bytes)) }];
  }
  sheets = sheets.filter((s) => s.rows.length > 0);
  if (sheets.length === 0) throw new ReadError("There is nothing in this file.");
  return sheets;
}
