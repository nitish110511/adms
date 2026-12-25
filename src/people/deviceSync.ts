import crypto from "node:crypto";
import { prisma } from "../db/client";
import { ANSWER_WITHIN, LOAD_PEOPLE, upsertDeviceUser } from "../adms/deviceUsers";
import { parseDeviceUsers } from "../adms/parsers/userinfo";
import type { DirectoryDevice, DirectoryPerson } from "./directory";

// Puts people on devices by queueing commands, which a device fetches on its
// next /iclock/getrequest and answers on /iclock/devicecmd.

const UPDATE = "DATA UPDATE USERINFO ";
const DELETE = "DATA DELETE USERINFO ";

// ZKTeco's own examples use short numbers as command ids, and a device has to
// send the id back whole.
const newCommandId = () => crypto.randomBytes(8).toString("hex");

// A tab separates the fields of a command and a line break ends it, so neither
// may come from a name: it could bring along a field like Pri=14 (admin).
const updateCommand = (pin: string, name: string) =>
  `${UPDATE}PIN=${pin}\tName=${name.replace(/\p{Cc}/gu, " ")}\tPri=0`;

const pinIn = (command: string) => /^DATA (?:UPDATE|DELETE) USERINFO PIN=([^\t]+)/.exec(command)?.[1] ?? null;

// Whether a device's own list of people is known.
export type DevicePeople =
  | "UNREAD"
  | "LOADING"
  | "READY"
  // It was asked, but no list came: it has nobody, or can't list them.
  | "UNLISTED";

export async function devicePeople(devices: DirectoryDevice[]): Promise<Map<string, DevicePeople>> {
  const loads = await prisma.deviceCommand.findMany({
    where: { deviceId: { in: devices.map((d) => d.id) }, command: LOAD_PEOPLE },
    orderBy: { createdAt: "asc" },
  });
  const latest = new Map(loads.map((c) => [c.deviceId, c]));
  return new Map(
    devices.map(({ id, peopleLoadedAt }) => {
      const last = latest.get(id);
      if (last?.status === "PENDING") return [id, "LOADING"];
      if (last?.status === "SENT" && last.sentAt) {
        const arrived = peopleLoadedAt !== null && peopleLoadedAt >= last.sentAt;
        if (!arrived && Date.now() - last.sentAt.getTime() < ANSWER_WITHIN) return [id, "LOADING"];
      }
      if (peopleLoadedAt) return [id, "READY"];
      return [id, last ? "UNLISTED" : "UNREAD"];
    })
  );
}

// Why someone was not sent to a device.
export type SkipReason =
  // The device's people aren't known yet, so the PIN may be someone else's.
  | "NOT_LOADED"
  // They can manage the device. Sending them could take that right away.
  | "ADMIN"
  // The device has them, but hasn't said whether they can manage it.
  | "UNKNOWN"
  | "NO_NAME";

export interface SendResult {
  queued: number;
  skipped: { pin: string; device: string; reason: SkipReason }[];
}

// Only ever sends ordinary users, by PIN and name: a new one, or the new name
// of one the device already has. Everything else about people who exist on a
// device (admin rights, password, face) stays as it is there.
export async function sendToDevices(
  devices: DirectoryDevice[],
  people: Pick<DirectoryPerson, "pin" | "name" | "deviceIds">[]
): Promise<SendResult> {
  const deviceId = { in: devices.map((d) => d.id) };
  const [users, waiting, listed] = await Promise.all([
    prisma.deviceUser.findMany({ where: { deviceId, pin: { in: people.map((p) => p.pin) } } }),
    prisma.deviceCommand.findMany({ where: { deviceId, status: "PENDING", command: { startsWith: UPDATE } } }),
    devicePeople(devices),
  ]);
  const reported = new Map(users.map((u) => [`${u.deviceId} ${u.pin}`, u]));

  const result: SendResult = { queued: 0, skipped: [] };
  const commands: { id: string; deviceId: string; command: string }[] = [];
  for (const device of devices) {
    const known = device.peopleLoadedAt !== null || listed.get(device.id) === "UNLISTED";
    for (const { pin, name, deviceIds } of people) {
      const user = reported.get(`${device.id} ${pin}`);
      const skip = (reason: SkipReason) => result.skipped.push({ pin, device: device.label, reason });
      if (!known) skip("NOT_LOADED");
      else if (!name) skip("NO_NAME");
      else if (user ? user.privilege === null : deviceIds.has(device.id)) skip("UNKNOWN");
      else if (user?.privilege) skip("ADMIN");
      else commands.push({ id: newCommandId(), deviceId: device.id, command: updateCommand(pin, name) });
    }
  }

  // The newest version replaces one that is still waiting.
  const sending = new Set(commands.map((c) => `${c.deviceId} ${pinIn(c.command)}`));
  const replaced = waiting.filter((c) => sending.has(`${c.deviceId} ${pinIn(c.command)}`)).map((c) => c.id);
  await prisma.$transaction([
    prisma.deviceCommand.deleteMany({ where: { id: { in: replaced }, status: "PENDING" } }),
    prisma.deviceCommand.createMany({ data: commands }),
  ]);
  result.queued = commands.length;
  return result;
}

// Deletes someone from the devices that have them, their face included.
export async function removeFromDevices(companyId: string, pin: string): Promise<void> {
  const [users, updates] = await Promise.all([
    prisma.deviceUser.findMany({ where: { pin, device: { companyId } } }),
    prisma.deviceCommand.findMany({ where: { device: { companyId }, command: { startsWith: UPDATE } } }),
  ]);
  const commands = updates.filter((c) => pinIn(c.command) === pin);
  const unsent = commands.filter((c) => c.status === "PENDING");
  const onDevices = new Set([...users, ...commands.filter((c) => c.status !== "PENDING")].map((r) => r.deviceId));
  await prisma.$transaction([
    prisma.deviceCommand.deleteMany({ where: { id: { in: unsent.map((c) => c.id) }, status: "PENDING" } }),
    prisma.deviceUser.deleteMany({ where: { id: { in: users.map((u) => u.id) } } }),
    prisma.deviceCommand.createMany({
      data: Array.from(onDevices, (deviceId) => ({ id: newCommandId(), deviceId, command: `${DELETE}PIN=${pin}` })),
    }),
  ]);
}

export async function loadFromDevices(deviceIds: string[]): Promise<void> {
  const waiting = await prisma.deviceCommand.findMany({
    where: { deviceId: { in: deviceIds }, status: "PENDING", command: LOAD_PEOPLE },
  });
  await prisma.deviceCommand.createMany({
    data: deviceIds
      .filter((id) => !waiting.some((c) => c.deviceId === id))
      .map((deviceId) => ({ id: newCommandId(), deviceId, command: LOAD_PEOPLE })),
  });
}

// What the last thing sent to a device about someone is waiting for. Nothing
// once the device has accepted it.
export type SyncState = { state: "WAITING" | "SENT" } | { state: "REFUSED"; code: number | null };

export async function syncStates(deviceIds: string[]): Promise<(deviceId: string, pin: string) => SyncState | null> {
  const commands = await prisma.deviceCommand.findMany({
    where: {
      deviceId: { in: deviceIds },
      OR: [{ command: { startsWith: UPDATE } }, { command: { startsWith: DELETE } }],
    },
    orderBy: { createdAt: "asc" },
  });
  // Later ones replace earlier ones.
  const latest = new Map(commands.map((c) => [`${c.deviceId} ${pinIn(c.command)}`, c]));
  return (deviceId, pin) => {
    const last = latest.get(`${deviceId} ${pin}`);
    if (!last || last.command.startsWith(DELETE) || last.status === "ACKED") return null;
    if (last.status === "FAILED") return { state: "REFUSED", code: resultCode(last.response ?? "") };
    return { state: last.status === "PENDING" ? "WAITING" : "SENT" };
  };
}

// Zero or more is success, below zero an error.
export function resultCode(result: string): number | null {
  const match = /(?:^|[&\s])Return=(-?\d+)/i.exec(result);
  return match ? Number(match[1]) : null;
}

// Brings the stored list of who is on a device up to date with a command it
// has carried out.
export async function applyToDirectory(deviceId: string, command: string): Promise<void> {
  if (command.startsWith(UPDATE)) {
    for (const user of parseDeviceUsers(command.slice(UPDATE.length))) await upsertDeviceUser(deviceId, user);
  }
  const deleted = command.startsWith(DELETE) ? pinIn(command) : null;
  if (deleted) await prisma.deviceUser.deleteMany({ where: { deviceId, pin: deleted } });
}
