import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { findColumns, linesOf } from "../admin-ui/src/utils/importColumns";
import { ReadError, readFile, readText } from "../admin-ui/src/utils/readTable";

// The panel reads spreadsheets itself, in the browser. Its code has nothing
// browser-only in it, so it can be tested here.

const cells = (text: string) => readText(text).map((r) => r.cells);
const file = (...parts: (string | Uint8Array)[]) => new File(parts as BlobPart[], "staff.csv");
const rowsOf = async (f: File) => (await readFile(f)).map((s) => s.rows.map((r) => r.cells));

// A zip like the ones Excel and LibreOffice write: LibreOffice leaves the sizes
// out of the local headers, so only the directory at the end can be trusted.
function zip(files: Record<string, string>, compress = true): Uint8Array {
  const local: Buffer[] = [];
  const directory: Buffer[] = [];
  let at = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = compress ? deflateRawSync(Buffer.from(content)) : Buffer.from(content);
    const method = compress ? 8 : 0;
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(8, 6);
    head.writeUInt16LE(method, 8);
    head.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(method, 10);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(at, 42);
    local.push(head, Buffer.from(name), data);
    directory.push(entry, Buffer.from(name));
    at += 30 + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...local, ...directory, end]);
}

const workbook = (sheets: string, targets: string[]) => ({
  "xl/workbook.xml": `<?xml version="1.0"?><workbook><sheets>${sheets}</sheets></workbook>`,
  "xl/_rels/workbook.xml.rels": `<Relationships>${targets
    .map((t, i) => `<Relationship Id="rId${i + 1}" Type="worksheet" Target="${t}"/>`)
    .join("")}</Relationships>`,
});
const oneSheet = workbook('<sheet name="Staff" sheetId="1" r:id="rId1"/>', ["worksheets/sheet1.xml"]);
const sheet = (rows: string) => `<worksheet><cols><col min="1"/></cols><sheetData>${rows}</sheetData></worksheet>`;

describe("reading text", () => {
  it("splits CSV and pasted cells, whichever separator they have", () => {
    const expected = [
      ["PIN", "Name"],
      ["12", "Ravi Kumar"],
    ];
    expect(cells("PIN,Name\r\n12,Ravi Kumar\r\n")).toEqual(expected);
    expect(cells("PIN;Name\n12;Ravi Kumar")).toEqual(expected);
    expect(cells("PIN\tName\r12\tRavi Kumar\r")).toEqual(expected);
    expect(cells("sep=|\r\nPIN|Name\r\n12|Ravi Kumar")).toEqual(expected);
    // Commas in the names, and in a title above the list.
    expect(cells("12;Kumar, Ravi;a\n13;Devi, Sita;b")).toEqual([
      ["12", "Kumar, Ravi", "a"],
      ["13", "Devi, Sita", "b"],
    ]);
    expect(cells("Shree Aluminium, staff, 2026\nPIN;Name\n12;Ravi\n13;Sita")[1]).toEqual(["PIN", "Name"]);
    expect(cells("just names\nRavi")).toEqual([["just names"], ["Ravi"]]);
  });

  it("keeps quoted cells whole, and quotes that are part of a name", () => {
    expect(cells('12,"Kumar, ""Pepe""\r\nRavi",x\r\n13,Sita "S" Devi,""')).toEqual([
      ["12", 'Kumar, "Pepe"\r\nRavi', "x"],
      ["13", 'Sita "S" Devi', ""],
    ]);
  });

  it("numbers rows as in the file and drops the empty ones", () => {
    expect(readText("PIN,Name\n\n,,\n12,Ravi\n").map((r) => r.number)).toEqual([1, 4]);
    expect(readText("  \n\t\n")).toEqual([]);
  });

  it("reads every way Excel saves text", async () => {
    const text = "PIN,Name\r\n12,José सुनील";
    const expected = [
      [
        ["PIN", "Name"],
        ["12", "José सुनील"],
      ],
    ];
    const utf16 = Buffer.from(text, "utf16le");
    expect(await rowsOf(file(text))).toEqual(expected);
    expect(await rowsOf(file("\uFEFF", text))).toEqual(expected);
    expect(await rowsOf(file(new Uint8Array([0xff, 0xfe]), utf16))).toEqual(expected);
    expect(await rowsOf(file(new Uint8Array([0xfe, 0xff]), Buffer.from(utf16).swap16()))).toEqual(expected);
    // The old code page of Windows.
    expect(await rowsOf(file(Buffer.from("PIN,Name\r\n12,José", "latin1")))).toEqual([
      [
        ["PIN", "Name"],
        ["12", "José"],
      ],
    ]);
  });
});

describe("reading Excel files", () => {
  const strings =
    "<sst><si><t>PIN</t></si><si><t>Name</t></si><si/>" +
    '<si><r><t xml:space="preserve">Ravi </t></r><r><rPr><b/></rPr><t>Kumar</t></r><rPh sb="0" eb="1"><t>no</t></rPh></si>' +
    "<si><t>A &amp; B &lt;C&gt; &#8364;&#x20AC;_x000A__x005F_x0041_</t></si></sst>";
  const rows =
    '<row r="1" spans="1:3"><c r="A1" t="s"><v>0</v></c><c r="B1" s="4" t="s"><v>1</v></c></row>' +
    // A gap, a number with a format, text in several pieces.
    '<row r="4"><c r="A4" s="2"><v>12</v></c><c r="B4" t="s"><v>3</v></c><c r="AB4"><v>1.2E8</v></c></row>' +
    '<row r="5"><c r="A5" s="1"/><c r="B5" t="s"><v>4</v></c></row>' +
    '<row r="6"><c r="A6"><f>1+12</f><v>13</v></c><c r="B6" t="str"><f>"Si"&amp;"ta"</f><v>Sita</v></c></row>' +
    '<row r="7"><c r="A7" s="1"/></row>' +
    '<row r="9"><c r="A9" t="b"><v>1</v></c><c r="B9" t="b"><v>0</v></c></row>' +
    '<row r="8"><c r="A8"><f>B1</f><v/></c><c r="B8" t="inlineStr"><is><t>Inline</t></is></c></row>';
  const expected = [
    [1, "PIN", "Name"],
    [4, "12", "Ravi Kumar"],
    [5, "", "A & B <C> €€\n_x0041_"],
    [6, "13", "Sita"],
    [9, "TRUE", "FALSE"],
    [8, "", "Inline"],
  ];

  it("reads the text of the cells, however it is stored", async () => {
    const parts = { ...oneSheet, "xl/sharedStrings.xml": strings, "xl/worksheets/sheet1.xml": sheet(rows) };
    for (const compressed of [true, false]) {
      const [staff] = await readFile(file(zip(parts, compressed)));
      expect(staff.name).toBe("Staff");
      expect(staff.rows.map((r) => [r.number, ...r.cells.slice(0, 2)])).toEqual(expected);
      expect(staff.rows[1].cells).toHaveLength(28);
      expect(staff.rows[1].cells[27]).toBe("120000000");
    }
  });

  it("reads files whose names all have a prefix, and rows without numbers", async () => {
    const prefixed = (xml: string) => xml.replace(/<(\/?)(?=[a-z])/gi, "<$1x:").replace(/ r="[A-Z]*\d+"/g, "");
    const plain =
      '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>3</v></c></row><row r="2"><c r="A2"><v>7</v></c></row>';
    const parts = Object.fromEntries(
      Object.entries({ ...oneSheet, "xl/sharedStrings.xml": strings, "xl/worksheets/sheet1.xml": sheet(plain) }).map(
        ([name, xml]) => [name, name.endsWith(".rels") ? xml : prefixed(xml)]
      )
    );
    expect((await readFile(file(zip(parts))))[0].rows).toEqual([
      { number: 1, cells: ["PIN", "Ravi Kumar"] },
      { number: 2, cells: ["7"] },
    ]);
  });

  it("offers the visible sheets that have something in them", async () => {
    const cell = (text: string) => sheet(`<row r="1"><c r="A1" t="inlineStr"><is><t>${text}</t></is></c></row>`);
    const parts = {
      ...workbook(
        '<sheet name="Old" state="hidden" r:id="rId1"/><sheet name="Tom &amp; Co" state="visible" r:id="rId3"/>' +
          '<sheet name="Empty" r:id="rId2"/><sheet name="Last" r:id="rId4"/>',
        ["worksheets/a.xml", "worksheets/b.xml", "/xl/worksheets/C.xml", "worksheets/d.xml"]
      ),
      "xl/worksheets/a.xml": cell("a"),
      "xl/worksheets/b.xml": sheet(""),
      "xl/worksheets/c.xml": cell("c"),
      "xl/worksheets/d.xml": cell("d"),
    };
    expect((await readFile(file(zip(parts)))).map((s) => [s.name, s.rows[0].cells[0]])).toEqual([
      ["Tom & Co", "c"],
      ["Last", "d"],
    ]);
  });

  it("says what to do with a file it can't read", async () => {
    const refused = async (...parts: (string | Uint8Array)[]) => {
      const error = await readFile(file(...parts)).catch((err) => err);
      expect(error).toBeInstanceOf(ReadError);
      return error.message as string;
    };
    expect(await refused(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1]))).toContain("without a password");
    expect(await refused(zip({ "a.txt": "x" }))).toContain("can't be read");
    expect(await refused(zip(oneSheet).subarray(0, 300))).toContain("can't be read");
    expect(await refused("")).toBe("There is nothing in this file.");
    expect(await refused(zip({ ...oneSheet, "xl/worksheets/sheet1.xml": sheet("") }))).toBe(
      "There is nothing in this file."
    );
  });
});

describe("finding the columns", () => {
  const found = (text: string) => {
    const { named, headings, rows, columns } = findColumns(readText(text));
    return { named, headings, first: rows[0]?.number, columns: Object.values(columns) };
  };

  it("knows the usual names, below a title too", () => {
    expect(
      found("Staff 2026\n\nS.No;Emp. Code;Employee Name;Father's Name;Dept.;Shift\n1;12;Ravi;Mohan;Furnace;Day")
    ).toEqual({
      named: true,
      headings: ["S.No", "Emp. Code", "Employee Name", "Father's Name", "Dept.", "Shift"],
      first: 4,
      columns: [1, 2, 4, null, 5],
    });
    // The clearest name wins, wherever it stands.
    expect(found("No.,Name,PIN\n1,Ravi,12").columns).toEqual([2, 1, null, null, null]);
    expect(found("No.,Name\n12,Ravi").columns).toEqual([0, 1, null, null, null]);
    expect(found("Name,Employee Number,,Pin code\nRavi,12,x,411001")).toMatchObject({
      headings: ["Name", "Employee Number", "Column C", "Pin code"],
      columns: [1, 0, null, null, null],
    });
  });

  it("goes by the contents when there are no names", () => {
    expect(found("Ravi Kumar\t12\tFurnace\nSita Devi\t13\t")).toEqual({
      named: false,
      headings: ["Column A (Ravi Kumar)", "Column B (12)", "Column C (Furnace)"],
      first: 1,
      columns: [1, 0, null, null, null],
    });
    expect(found("Ravi Kumar\nSita Devi").columns).toEqual([null, 0, null, null, null]);
  });

  it("turns rows into lines and leaves out those with nothing to use", () => {
    const { rows, columns } = findColumns(readText(`PIN,Name,Mobile\n12,Ravi,98\n,,99\n13\n14,${"x".repeat(300)}`));
    const lines = linesOf(rows, columns);
    expect(lines.map((l) => l.number)).toEqual([2, 4, 5]);
    expect(lines[0].line).toEqual({ pin: "12", name: "Ravi", group: "", level: "", shift: "" });
    expect(lines[1].line).toMatchObject({ pin: "13", name: "" });
    expect(lines[2].line.name).toHaveLength(200);
  });
});
