import { PersonLevel } from "@prisma/client";
import { prisma } from "../db/client";

// Everyone ADMS knows of. There is no single table for them: a person can be
// known because an admin added them, because a device reported them, or only
// because they punched. One PIN in one company is one person, whichever of its
// devices they use.
export interface DirectoryPerson {
  companyId: string;
  companyName: string;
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

export interface DirectoryDevice {
  id: string;
  companyId: string;
  label: string;
  timezone: string;
  peopleLoadedAt: Date | null;
}

export interface DirectoryFilter {
  // Undefined means every company (super admins only - the caller checks).
  companyId?: string;
  pin?: string;
  // Only these groups. Null stands for people without one.
  groupIds?: (string | null)[];
}

export const personKey = (companyId: string, pin: string) => `${companyId} ${pin}`;

// PINs are usually numbers: 9 before 10, not after it.
export const comparePins = (a: { pin: string }, b: { pin: string }) =>
  a.pin.length - b.pin.length || (a.pin < b.pin ? -1 : a.pin > b.pin ? 1 : 0);

export async function loadDirectory({
  companyId,
  pin,
  groupIds,
}: DirectoryFilter): Promise<{ devices: DirectoryDevice[]; people: Map<string, DirectoryPerson> }> {
  const inCompany = companyId ? { companyId } : {};
  const devices = (
    await prisma.device.findMany({
      where: inCompany,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      include: { company: { select: { name: true } } },
    })
  ).map((d) => ({
    id: d.id,
    companyId: d.companyId,
    companyName: d.company.name,
    label: d.label ?? d.serialNumber,
    timezone: d.timezone,
    peopleLoadedAt: d.peopleLoadedAt,
  }));
  const deviceById = new Map(devices.map((d) => [d.id, d]));
  const deviceId = { in: devices.map((d) => d.id) };

  const [spans, onDevices, entered] = await Promise.all([
    prisma.punchRecord.groupBy({
      by: ["deviceId", "devicePin"],
      where: { deviceId, ...(pin ? { devicePin: pin } : {}) },
      _min: { punchTime: true },
      _max: { punchTime: true, receivedAt: true },
    }),
    // Oldest first, so the most recently reported name wins below.
    prisma.deviceUser.findMany({ where: { deviceId, ...(pin ? { pin } : {}) }, orderBy: { updatedAt: "asc" } }),
    prisma.person.findMany({
      where: { ...inCompany, ...(pin ? { pin } : {}) },
      include: { company: { select: { name: true } }, group: { select: { id: true, name: true } } },
    }),
  ]);

  const people = new Map<string, DirectoryPerson>();
  function personAt(company: { id: string; name: string }, personPin: string): DirectoryPerson {
    const key = personKey(company.id, personPin);
    let person = people.get(key);
    if (!person) {
      person = {
        companyId: company.id,
        companyName: company.name,
        pin: personPin,
        name: null,
        deviceName: null,
        level: "WORKER",
        group: null,
        firstPunch: null,
        lastPunch: null,
        timezone: devices.find((d) => d.companyId === company.id)?.timezone ?? "UTC",
        deviceIds: new Set(),
      };
      people.set(key, person);
    }
    return person;
  }

  for (const span of spans) {
    const device = deviceById.get(span.deviceId)!;
    const person = personAt({ id: device.companyId, name: device.companyName }, span.devicePin);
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
    const device = deviceById.get(user.deviceId)!;
    const person = personAt({ id: device.companyId, name: device.companyName }, user.pin);
    person.deviceIds.add(device.id);
    if (user.name) person.name = person.deviceName = user.name;
  }
  for (const row of entered) {
    const person = personAt({ id: row.companyId, name: row.company.name }, row.pin);
    if (row.name) person.name = row.name;
    person.level = row.level;
    person.group = row.group;
  }

  if (groupIds) {
    for (const [key, person] of people) if (!groupIds.includes(person.group?.id ?? null)) people.delete(key);
  }
  return { devices, people };
}
