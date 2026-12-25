// The actual data-retention deletion logic, factored out of worker.ts so
// it can be imported (by tests, or anything else) without pulling in
// worker.ts's module-level `main().catch(...)` - importing worker.ts
// itself starts an infinite polling loop as a side effect of the import,
// which is fine for the real worker process but not something a test (or
// any other consumer) should ever trigger by accident.
import { prisma } from "./db/client";
import { appLogger as logger } from "./logger";
import { computeRetentionCutoff, getOrCreatePlatformSettings } from "./utils/retention";
import { UNVERIFIED_SIGNUP_TTL_HOURS } from "./utils/emailVerification";

export interface RetentionSweepResult {
  retentionDays: number;
  cutoff: Date;
  punchRetentionDays: number;
  deletedPunchRecords: number;
  deletedRawRequestLogs: number;
  deletedDeviceRawLogs: number;
  deletedUnregisteredDevicePings: number;
  deletedDeviceCommands: number;
  deletedUnverifiedCompanies: number;
}

// Remembers how far each company's punches are about to be deleted
// (Company.punchesDeletedTo). Attendance can't tell a deleted punch from one
// that was never made, so it has to say from when on its days are whole, above
// all before a month is locked for good.
async function notePunchesDeleted(cutoff: Date): Promise<void> {
  const last = await prisma.punchRecord.groupBy({
    by: ["deviceId"],
    where: { receivedAt: { lt: cutoff } },
    _max: { punchTime: true },
  });
  if (last.length === 0) return;
  const lastOf = new Map(last.map((l) => [l.deviceId, l._max.punchTime!.getTime()]));
  const devices = await prisma.device.findMany({
    where: { id: { in: Array.from(lastOf.keys()) } },
    select: { id: true, companyId: true },
  });
  // A device whose clock runs ahead must not put this in the future. A punch is
  // in local time, which is at most 14 hours ahead of the server's.
  const latest = cutoff.getTime() + 14 * 60 * 60 * 1000;
  for (const { id, companyId } of devices) {
    const punchesDeletedTo = new Date(Math.min(lastOf.get(id)!, latest));
    await prisma.company.updateMany({
      where: { id: companyId, OR: [{ punchesDeletedTo: null }, { punchesDeletedTo: { lt: punchesDeletedTo } }] },
      data: { punchesDeletedTo },
    });
  }
}

// Deletes rows older than the configured data retention window
// (PlatformSettings.dataRetentionDays, default 30 - see
// src/admin/settings.ts). Punch/attendance records (and, via cascade,
// their webhook delivery history), raw request/device logs, unregistered-
// device ping logs, and device command history are all in scope; Devices,
// Companies, AdminUsers, and PendingDevice (live "not yet claimed" state,
// not historical log data) are never touched by the retention window.
// Punches can be given their own, usually longer, window
// (punchRetentionDays), because attendance is calculated from them.
//
// One exception: a public signup whose email was never verified within
// UNVERIFIED_SIGNUP_TTL_HOURS is deleted whole (company and its admins), so
// junk signups don't pile up and their slug/email are freed. Only companies
// where every admin is unverified (see isEmailVerified) and no device is
// registered qualify; accounts that never went through the new signup
// flow can never match.
export async function runRetentionSweep(): Promise<RetentionSweepResult> {
  const settings = await getOrCreatePlatformSettings(prisma);
  const cutoff = computeRetentionCutoff(settings.dataRetentionDays);
  const punchRetentionDays = settings.punchRetentionDays ?? settings.dataRetentionDays;
  const expiredPunches = { receivedAt: { lt: computeRetentionCutoff(punchRetentionDays) } };
  await notePunchesDeleted(expiredPunches.receivedAt.lt);

  const [punchRecords, rawRequestLogs, deviceRawLogs, unregisteredDevicePings, deviceCommands] = await Promise.all([
    prisma.punchRecord.deleteMany({ where: expiredPunches }),
    prisma.rawRequestLog.deleteMany({ where: { createdAt: { lt: cutoff } } }),
    prisma.deviceRawLog.deleteMany({ where: { createdAt: { lt: cutoff } } }),
    prisma.unregisteredDevicePing.deleteMany({ where: { createdAt: { lt: cutoff } } }),
    prisma.deviceCommand.deleteMany({ where: { createdAt: { lt: cutoff } } }),
  ]);
  const unverifiedCompanies = await prisma.company.deleteMany({
    where: {
      createdAt: { lt: new Date(Date.now() - UNVERIFIED_SIGNUP_TTL_HOURS * 60 * 60 * 1000) },
      // Same rule as isEmailVerified(): only admins who were sent a
      // verification email and never clicked it count as unverified.
      adminUsers: { some: {}, every: { emailVerifiedAt: null, emailVerificationSentAt: { not: null } } },
      devices: { none: {} },
    },
  });

  const result: RetentionSweepResult = {
    retentionDays: settings.dataRetentionDays,
    cutoff,
    punchRetentionDays,
    deletedPunchRecords: punchRecords.count,
    deletedRawRequestLogs: rawRequestLogs.count,
    deletedDeviceRawLogs: deviceRawLogs.count,
    deletedUnregisteredDevicePings: unregisteredDevicePings.count,
    deletedDeviceCommands: deviceCommands.count,
    deletedUnverifiedCompanies: unverifiedCompanies.count,
  };

  const totalDeleted =
    result.deletedPunchRecords +
    result.deletedRawRequestLogs +
    result.deletedDeviceRawLogs +
    result.deletedUnregisteredDevicePings +
    result.deletedDeviceCommands +
    result.deletedUnverifiedCompanies;
  if (totalDeleted > 0) {
    logger.info(result, "data retention sweep deleted expired rows");
  }
  return result;
}
