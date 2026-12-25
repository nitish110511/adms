import { Request, Response } from "express";
import { prisma } from "../db/client";
import { deviceLogger } from "../logger";
import { applyToDirectory, resultCode } from "../people/deviceSync";
import { resolveDevice, sendRejected, sendUnclaimed, touchDevice } from "./deviceLookup";

// A device that fetched several commands may answer them all in one request,
// one "ID=..." line each. Split only there: the answer to one command can
// itself run over several lines.
function splitResults(body: string): string[] {
  return body.split(/\r?\n(?=ID=[^&\s]+&Return=)/);
}

// POST /iclock/devicecmd?SN=... - device reports command execution result.
// Body is typically "ID=<commandId>&Return=<code>&CMD=<...>" as query-string-style text.
export async function handleDeviceCmd(req: Request, res: Response) {
  const sn = String(req.query.SN ?? "");
  const body = typeof req.body === "string" ? req.body : "";
  deviceLogger.info({ sn, body }, "devicecmd ack");

  const { device, trusted } = await resolveDevice(req, body);
  if (!device) {
    // Data-bearing (the device's own command-execution report), same as
    // cdata POST - withhold the ack (503) rather than silently discard it.
    // In practice an unclaimed device has no DeviceCommand rows to ack in
    // the first place (nothing has ever been queued for it), so this is
    // mostly defensive consistency with cdata POST's policy.
    sendUnclaimed(res);
    return;
  }
  if (!trusted) {
    sendRejected(res);
    return;
  }

  await touchDevice(device.id);

  for (const result of splitResults(body)) {
    // [^&\s]+, not \S+: the body is documented (and observed) as
    // &-joined fields ("ID=<id>&Return=<code>&CMD=<...>"), so \S+ would
    // greedily swallow every field after ID= too, unless ID happened to be
    // the last one - silently breaking ACK matching for any other body
    // shape. Caught live: a real ACK attempt captured
    // "ID=<realId>&Return=0&CMD=..." whole as the "id", which then matched
    // no row and got logged as "ack for unknown command id" even though
    // the real id was right there at the start.
    const id = /ID=([^&\s]+)/.exec(result)?.[1];
    if (!id) continue;

    try {
      const command = await prisma.deviceCommand.findFirst({ where: { id, deviceId: device.id } });
      if (!command) {
        deviceLogger.warn({ sn, commandId: id }, "devicecmd ack for unknown command id");
        continue;
      }
      const code = resultCode(result);
      const refused = code !== null && code < 0;
      if (!refused) await applyToDirectory(device.id, command.command);
      await prisma.deviceCommand.update({
        where: { id },
        data: { status: refused ? "FAILED" : "ACKED", ackedAt: new Date(), response: result },
      });
    } catch (err) {
      // Still acked below: asking the device to repeat this wouldn't help.
      deviceLogger.warn({ err, sn, commandId: id }, "failed to record a devicecmd result");
    }
  }

  res.status(200).type("text/plain; charset=UTF-8").send("OK");
}
