export interface ParsedDeviceUser {
  pin: string;
  // Empty when the person has no name saved on the device.
  name: string;
  // 0 is an ordinary user, anything else some kind of administrator. Null
  // when the line doesn't say.
  privilege: number | null;
}

// Reads the people out of a device's user upload. Firmware sends them in two
// shapes: "USER PIN=1\tName=Ravi\tPri=0\tPasswd=\tCard=..." lines mixed in
// with OPLOG/FP/FACE lines (table=OPERLOG), or bare "PIN=1\tName=Ravi\t..."
// lines (table=USERINFO). Every other kind of line starts with its own
// keyword ("FP PIN=1\t..."), so it never matches.
//
// Only these fields are read: the same line also carries the person's device
// password and card number, which nothing here needs.
export function parseDeviceUsers(body: string): ParsedDeviceUser[] {
  const users = new Map<string, ParsedDeviceUser>();
  for (const line of body.split(/\r?\n/)) {
    const match = /^\s*(?:USER(?:INFO)?\s+)?(PIN=.*)$/i.exec(line);
    if (!match) continue;

    const fields = new Map<string, string>();
    for (const part of match[1].split("\t")) {
      const eq = part.indexOf("=");
      // Postgres can't store a NUL byte, so a stray one would lose the whole batch.
      if (eq > 0) fields.set(part.slice(0, eq).trim().toLowerCase(), part.slice(eq + 1).replace(/\0/g, "").trim());
    }

    const pin = fields.get("pin");
    const name = fields.get("name");
    // No Name field at all means "not reported", which is not the same as blank.
    if (!pin || name === undefined) continue;
    const privilege = fields.get("pri") ?? fields.get("privilege") ?? "";
    users.set(pin, { pin, name, privilege: /^\d{1,4}$/.test(privilege) ? Number(privilege) : null });
  }
  return Array.from(users.values());
}
