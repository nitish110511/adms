import { prisma } from "../db/client";
import { deviceLogger } from "../logger";
import { parseDeviceUsers } from "./parsers/userinfo";

// Keeps the name each device has for each PIN, so the admin panel can show
// who punched - a punch line itself only ever carries the PIN.
//
// Best effort on purpose: a missing name must never cost the device its ack.
export async function saveDeviceUsers(deviceId: string, body: string): Promise<void> {
  const users = parseDeviceUsers(body);
  if (users.length === 0) return;

  try {
    await prisma.$transaction(
      users.map(({ pin, name }) =>
        name
          ? prisma.deviceUser.upsert({
              where: { deviceId_pin: { deviceId, pin } },
              update: { name },
              create: { deviceId, pin, name },
            })
          : // Blank on the device: drop the old name, or a PIN handed to
            // someone new would keep showing the person who had it before.
            prisma.deviceUser.deleteMany({ where: { deviceId, pin } })
      )
    );
    deviceLogger.info({ deviceId, users: users.length }, "device user names saved");
  } catch (err) {
    deviceLogger.error({ err, deviceId }, "failed to save device user names");
  }
}
