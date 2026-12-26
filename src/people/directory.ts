import { PersonLevel } from "@prisma/client";
import { prisma } from "../db/client";

// Everyone ADMS knows of in one company. There is no single table for them: a
// person can be known because an admin added them, because a device reported
// them, or only because they punched. One PIN in one company is one person,
// whichever of its devices they use, and never the same person as that PIN in
// another company. So nothing here ever mixes companies.
export interface DirectoryPerson {
  pin: string;
  name: string | null;
  // What the devices call them, when that isn't what an admin entered.
  deviceName: string | null;
  level: PersonLevel;
  group: { id: string; name: string } | null;
  // Device wall-clock times, like PunchRecord.punchTime. Null for someone who
  // has never punched.
  firstPunch: number | null;
  lastPunch: number | null;
  // The clock they punch by: that of the device they used last.
  timezone: string;
  // Devices that have them: those that reported them, and those they punched on
  // since the device last listed its people.
  deviceIds: Set<string>;
}

export const LEVEL_LABELS: Record<PersonLevel, string> = { WORKER: "Worker", MANAGER: "Manager" };

export interface DirectoryDevice {
  id: string;
  label: string;
  timezone: string;
  peopleLoadedAt: Date | null;
}

export interface DirectoryFilter {
  companyId: string;
  // Only these people.
  pins?: string[];
  // Only these groups. Null stands for people without one.
  groupIds?: (string | null)[];
}

// PINs are usually numbers: 9 before 10, not after it.
export const comparePins = (a: { pin: string }, b: { pin: string }) =>
  a.pin.length - b.pin.length || (a.pin < b.pin ? -1 : a.pin > b.pin ? 1 : 0);

// What every ZKTeco terminal can store. No leading zero: some drop it, and
// "07" would come back as someone else.
export const isUsablePin = (pin: string) => /^[1-9]\d{0,8}$/.test(pin);

// The number after the highest of these PINs, or null if there is none left.
export function nextPin(pins: Iterable<string>): string | null {
  let highest = 0;
  for (const pin of pins) if (isUsablePin(pin)) highest = Math.max(highest, Number(pin));
  return highest < 999_999_999 ? String(highest + 1) : null;
}

// The people are by PIN.
export async function loadDirectory({
  companyId,
  pins,
  groupIds,
}: DirectoryFilter): Promise<{ devices: DirectoryDevice[]; people: Map<string, DirectoryPerson> }> {
  const devices = (
    await prisma.device.findMany({ where: { companyId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] })
  ).map((d) => ({
    id: d.id,
    label: d.label ?? d.serialNumber,
    timezone: d.timezone,
    peopleLoadedAt: d.peopleLoadedAt,
  }));
  const deviceById = new Map(devices.map((d) => [d.id, d]));
  const deviceId = { in: devices.map((d) => d.id) };
  const pin = pins && { in: pins };

  const [spans, onDevices, entered] = await Promise.all([
    prisma.punchRecord.groupBy({
      by: ["deviceId", "devicePin"],
      where: { deviceId, devicePin: pin },
      _min: { punchTime: true },
      _max: { punchTime: true, receivedAt: true },
    }),
    // Oldest first, so the most recently reported name wins below.
    prisma.deviceUser.findMany({ where: { deviceId, pin }, orderBy: { updatedAt: "asc" } }),
    prisma.person.findMany({
      where: { companyId, pin },
      include: { group: { select: { id: true, name: true } } },
    }),
  ]);

  const people = new Map<string, DirectoryPerson>();
  function personAt(personPin: string): DirectoryPerson {
    let person = people.get(personPin);
    if (!person) {
      person = {
        pin: personPin,
        name: null,
        deviceName: null,
        level: "WORKER",
        group: null,
        firstPunch: null,
        lastPunch: null,
        timezone: devices[0]?.timezone ?? "UTC",
        deviceIds: new Set(),
      };
      people.set(personPin, person);
    }
    return person;
  }

  for (const span of spans) {
    const device = deviceById.get(span.deviceId)!;
    const person = personAt(span.devicePin);
    const first = span._min.punchTime!.getTime();
    const last = span._max.punchTime!.getTime();
    if (!device.peopleLoadedAt || span._max.receivedAt! > device.peopleLoadedAt) person.deviceIds.add(device.id);
    if (person.firstPunch === null || first < person.firstPunch) person.firstPunch = first;
    if (person.lastPunch === null || last > person.lastPunch) {
      person.lastPunch = last;
      person.timezone = device.timezone;
    }
  }
  for (const user of onDevices) {
    const person = personAt(user.pin);
    person.deviceIds.add(user.deviceId);
    if (user.name) person.name = person.deviceName = user.name;
  }
  for (const row of entered) {
    const person = personAt(row.pin);
    if (row.name) person.name = row.name;
    person.level = row.level;
    person.group = row.group;
  }

  if (groupIds) {
    for (const { pin, group } of people.values()) if (!groupIds.includes(group?.id ?? null)) people.delete(pin);
  }
  return { devices, people };
}
