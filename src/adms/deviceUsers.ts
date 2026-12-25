import { prisma } from "../db/client";
import { deviceLogger } from "../logger";
import { ParsedDeviceUser, parseDeviceUsers } from "./parsers/userinfo";

// Asks a device for everyone it has. It answers with ordinary user uploads to
// /iclock/cdata.
export const LOAD_PEOPLE = "DATA QUERY USERINFO";
// How long after being asked a device may still send its list.
export const ANSWER_WITHIN = 10 * 60 * 1000;

export const upsertDeviceUser = (deviceId: string, { pin, name, privilege }: ParsedDeviceUser) =>
  prisma.deviceUser.upsert({
    where: { deviceId_pin: { deviceId, pin } },
    // A blank name replaces the old one, or a PIN handed to someone new would
    // keep showing the person who had it before.
    update: { name, privilege: privilege ?? undefined },
    create: { deviceId, pin, name, privilege },
  });

// Keeps who each device has, so the admin panel can show who punched - a punch
// line itself only ever carries the PIN - and knows whom it may update there.
//
// Best effort on purpose: a missing name must never cost the device its ack.
export async function saveDeviceUsers(deviceId: string, body: string): Promise<void> {
  const users = parseDeviceUsers(body);
  if (users.length === 0) return;

  try {
    await prisma.$transaction([
      ...users.map((user) => upsertDeviceUser(deviceId, user)),
      // The list arriving is what counts as the answer, not the confirmation of
      // the command: that can come first, or never, or without any list.
      prisma.device.updateMany({
        where: {
          id: deviceId,
          commands: { some: { command: LOAD_PEOPLE, sentAt: { gte: new Date(Date.now() - ANSWER_WITHIN) } } },
        },
        data: { peopleLoadedAt: new Date() },
      }),
    ]);
    deviceLogger.info({ deviceId, users: users.length }, "device user names saved");
  } catch (err) {
    deviceLogger.error({ err, deviceId }, "failed to save device user names");
  }
}
