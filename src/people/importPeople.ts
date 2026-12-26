import crypto from "node:crypto";
import { PersonLevel } from "@prisma/client";
import { prisma } from "../db/client";
import { shiftOn } from "../attendance/calculate";
import { loadRules, loadShiftChanges } from "../attendance/data";
import { lockedBecause } from "../attendance/locked";
import { DirectoryDevice, DirectoryPerson, isUsablePin, LEVEL_LABELS, loadDirectory, nextPin } from "./directory";
import { SendResult, sendToDevices } from "./deviceSync";

// Adds and updates people from a list, usually a spreadsheet. The list is
// checked first: the admin sees what each line would do, and then exactly that
// is saved. No line removes anyone, and an empty cell changes nothing.

export const MAX_LINES = 2000;
// The same limits as on the People page.
const MAX_NAME = 40;
const MAX_GROUP = 50;
const MAX_GROUPS = 200;

export interface ImportLine {
  pin: string;
  name: string;
  group: string;
  level: string;
  shift: string;
}

export interface ImportList {
  lines: ImportLine[];
  // The day from which the shifts in the list count.
  shiftsFrom: string;
  // Give people without a PIN the next free one.
  freePins: boolean;
}

export interface PlannedLine {
  // Null when the line has none that can be used.
  pin: string | null;
  // The name they will have.
  name: string | null;
  // Nobody has this PIN yet.
  isNew: boolean;
  changes: { field: "name" | "group" | "level" | "shift"; from: string | null; to: string | null }[];
  // What has to be put right first. A line with any of these is left out.
  problems: string[];
}

export interface ImportPlan {
  lines: PlannedLine[];
  newGroups: string[];
  // Stands for exactly this plan, so that nothing else gets saved.
  key: string;
}

// What a line stores. A field that isn't there stays as it is.
interface Save {
  pin: string;
  name: string | null;
  // Undefined for someone new.
  person: DirectoryPerson | undefined;
  newName?: string;
  group?: string | null;
  level?: PersonLevel;
  shiftId?: string | null;
}

export interface PlannedImport {
  plan: ImportPlan;
  saves: Save[];
  devices: DirectoryDevice[];
}

// Spreadsheets bring along double, trailing and non-breaking spaces and line
// breaks, and a cut-off emoji can't be stored. The apostrophe is the one that a
// download puts before a name like "=A1".
const clean = (text: string) =>
  text
    .normalize("NFC")
    .replace(/[\s\p{Cc}\p{Cs}]+/gu, " ")
    .trim()
    .replace(/^'(?=[=+\-@])/, "");
const fold = (text: string) => clean(text).toLowerCase();
const withoutZeros = (pin: string) => pin.replace(/^0+(?=\d)/, "");

// Finds someone by the PIN in a list. Lists pad numbers ("0012") and
// spreadsheets drop the zeros again, so without an exact match, the only one
// with the same number is meant.
function personFinder(people: Map<string, DirectoryPerson>) {
  const byNumber = new Map<string, DirectoryPerson[]>();
  for (const person of people.values()) {
    if (!/^\d+$/.test(person.pin)) continue;
    const number = withoutZeros(person.pin);
    byNumber.set(number, [...(byNumber.get(number) ?? []), person]);
  }
  return (pin: string): DirectoryPerson | undefined => {
    const candidates = byNumber.get(withoutZeros(pin)) ?? [];
    return people.get(pin) ?? (candidates.length === 1 ? candidates[0] : undefined);
  };
}

export async function planImport(companyId: string, list: ImportList): Promise<PlannedImport> {
  const { lines, shiftsFrom, freePins } = list;
  const rules = await loadRules(companyId);
  const [{ devices, people }, groups, shiftChanges, locked] = await Promise.all([
    loadDirectory({ companyId }),
    prisma.personGroup.findMany({ where: { companyId }, select: { name: true } }),
    loadShiftChanges(companyId, rules),
    lockedBecause(companyId, shiftsFrom),
  ]);
  const findPerson = personFinder(people);
  const pinsByName = new Map<string, string[]>();
  for (const { pin, name } of people.values()) {
    if (name) pinsByName.set(fold(name), [...(pinsByName.get(fold(name)) ?? []), pin]);
  }
  const groupNames = new Map(groups.map((g) => [fold(g.name), g.name]));

  // Who each line is about, before anything else: a PIN that turns up twice is
  // a problem in both places, and free numbers come after all of these.
  const rows = lines.map((line) => {
    // A number column can come out as "12.0".
    const given = clean(line.pin).replace(/^(\d+)\.0+$/, "$1");
    const person = given ? findPerson(given) : undefined;
    return { line, given, person, pin: person?.pin ?? withoutZeros(given) };
  });
  const uses = new Map<string, number>();
  for (const { pin } of rows) uses.set(pin, (uses.get(pin) ?? 0) + 1);
  let free = nextPin([...people.keys(), ...uses.keys()]);

  const planned = rows.map(({ line, given, person, pin }): { line: PlannedLine; save: Save } => {
    const problems: string[] = [];
    const changes: PlannedLine["changes"] = [];
    const name = clean(line.name);
    const currentName = person?.name ? clean(person.name) : null;
    const save: Save = { pin, name: name || currentName, person };

    if (given) {
      if (uses.get(pin)! > 1) problems.push(`PIN ${pin} is in the list ${uses.get(pin)} times`);
      if (!person && !isUsablePin(pin)) {
        problems.push(
          /^\d+(\.\d+)?e\+?\d+$/i.test(given)
            ? `The spreadsheet has shortened this PIN to ${given}. Format the column as a whole number`
            : `PIN "${given}" can't be used. It has to be a number of 1 to 9 digits`
        );
      }
      if (!person && !name) problems.push("Fill in the name");
    } else if (!name) {
      problems.push("There is no PIN and no name");
    } else if (pinsByName.has(fold(name))) {
      const pins = pinsByName.get(fold(name))!.join(" and ");
      problems.push(`${name} is already here with PIN ${pins}. Fill in the PIN, or a new one for someone else`);
    } else if (!freePins) {
      problems.push("There is no PIN");
    } else if (!free) {
      problems.push("There is no free PIN left");
    } else {
      save.pin = free;
      free = nextPin([free]);
    }

    if (name && name !== currentName) {
      if (name.length > MAX_NAME) problems.push(`The name is longer than ${MAX_NAME} characters`);
      // What Excel leaves of names in Hindi, for example, in a plain CSV file.
      if (name.includes("??")) problems.push("This name lost its letters in the CSV file. Use the Excel file (.xlsx)");
      changes.push({ field: "name", from: currentName, to: name });
      save.newName = name;
    }

    const group = clean(line.group);
    if (group) {
      const wanted = fold(group) === "no group" ? null : (groupNames.get(fold(group)) ?? group);
      if (wanted && wanted.length > MAX_GROUP) problems.push(`The group is longer than ${MAX_GROUP} characters`);
      // The first spelling counts for the lines after it.
      if (wanted) groupNames.set(fold(group), wanted);
      if (wanted !== (person?.group?.name ?? null)) {
        changes.push({ field: "group", from: person?.group?.name ?? null, to: wanted });
        save.group = wanted;
      }
    }

    const level = clean(line.level);
    if (level) {
      const wanted = (Object.keys(LEVEL_LABELS) as PersonLevel[]).find((l) => fold(LEVEL_LABELS[l]) === fold(level));
      if (!wanted) problems.push(`Level "${level}" has to be Worker or Manager`);
      else if (wanted !== person?.level) {
        changes.push({ field: "level", from: person ? LEVEL_LABELS[person.level] : null, to: LEVEL_LABELS[wanted] });
        save.level = wanted;
      }
    }

    const shift = clean(line.shift);
    if (shift) {
      const wanted = fold(shift) === "not tracked" ? null : rules.shifts.find((s) => fold(s.name) === fold(shift));
      const current = shiftOn(shiftsFrom, shiftChanges.get(save.pin) ?? [], rules.defaultShift);
      if (wanted === undefined) {
        const add = "Add it under Attendance > Shifts & rules, or leave the shift column out";
        problems.push(`There is no shift called "${shift}". ${add}`);
      } else {
        if (wanted !== current) {
          if (locked) problems.push(locked);
          // The starting shift has no entry of its own that could be chosen.
          else if (wanted?.id === null) problems.push("Save your shifts under Attendance > Shifts & rules first");
          save.shiftId = wanted?.id ?? null;
        }
        if (wanted !== current || !person) {
          const label = (s: typeof current) => s?.name ?? "Not tracked";
          changes.push({ field: "shift", from: person ? label(current) : null, to: label(wanted) });
        }
      }
    }

    return { line: { pin: save.pin || null, name: save.name, isNew: !person, changes, problems }, save };
  });

  const known = new Set(groups.map((g) => g.name));
  const inNewGroup = () =>
    planned.filter(({ line, save }) => line.problems.length === 0 && save.group && !known.has(save.group));
  const count = known.size + new Set(inNewGroup().map(({ save }) => save.group)).size;
  if (count > MAX_GROUPS) {
    // Most likely another column was taken for the group.
    for (const { line } of inNewGroup()) {
      line.problems.push(`This list would make ${count} groups. A company can have ${MAX_GROUPS}`);
    }
  }

  const plan = {
    lines: planned.map(({ line }) => line),
    newGroups: Array.from(new Set(inNewGroup().map(({ save }) => save.group!))),
  };
  const key = crypto
    .createHash("sha256")
    .update(JSON.stringify([shiftsFrom, plan]))
    .digest("hex");
  const saves = planned
    .filter(({ line }) => line.problems.length === 0 && line.changes.length > 0)
    .map(({ save }) => save);
  return { plan: { ...plan, key }, saves, devices };
}

export interface ImportResult {
  added: number;
  changed: number;
  sent: SendResult;
}

export async function saveImport(
  companyId: string,
  { plan, saves, devices }: PlannedImport,
  shiftsFrom: string,
  deviceIds: string[]
): Promise<ImportResult> {
  const fromDate = new Date(shiftsFrom);
  const entered = saves.filter((s) => s.newName !== undefined || s.group !== undefined || s.level !== undefined);
  const moved = saves.filter((s) => s.shiftId !== undefined);
  await prisma.$transaction(
    async (tx) => {
      await tx.personGroup.createMany({ data: plan.newGroups.map((name) => ({ companyId, name })) });
      const groups = await tx.personGroup.findMany({ where: { companyId } });
      const groupIds = new Map(groups.map((g) => [g.name, g.id]));
      const fields = ({ person, newName, group, level }: Save) => ({
        // As when editing one person: the device's own name isn't stored again.
        name: newName !== undefined && newName === person?.deviceName ? null : newName,
        // Without an id, a group was just removed, and "" makes the import fail.
        groupId: group ? (groupIds.get(group) ?? "") : group,
        level,
      });

      const pin = { in: entered.map((s) => s.pin) };
      const rows = await tx.person.findMany({ where: { companyId, pin }, select: { pin: true } });
      const stored = new Set(rows.map((p) => p.pin));
      await tx.person.createMany({
        data: entered.filter((s) => !stored.has(s.pin)).map((s) => ({ companyId, pin: s.pin, ...fields(s) })),
      });
      for (const s of entered.filter((e) => stored.has(e.pin))) {
        await tx.person.update({ where: { companyId_pin: { companyId, pin: s.pin } }, data: fields(s) });
      }

      const changes = moved.map((s) => ({ companyId, pin: s.pin, fromDate, shiftId: s.shiftId! }));
      await tx.shiftAssignment.deleteMany({ where: { companyId, fromDate, pin: { in: moved.map((s) => s.pin) } } });
      await tx.shiftAssignment.createMany({ data: changes });
    },
    { timeout: 60_000 }
  );

  // Someone new goes to every chosen device, a new name only where they are.
  const sent: SendResult = { queued: 0, skipped: [] };
  for (const device of devices.filter((d) => deviceIds.includes(d.id))) {
    const people = saves
      .filter((s) => (s.person ? s.newName !== undefined && s.person.deviceIds.has(device.id) : true))
      .map((s) => ({ pin: s.pin, name: s.name, deviceIds: s.person?.deviceIds ?? new Set<string>() }));
    const result = await sendToDevices([device], people);
    sent.queued += result.queued;
    sent.skipped.push(...result.skipped);
  }
  const added = saves.filter((s) => !s.person).length;
  return { added, changed: saves.length - added, sent };
}
