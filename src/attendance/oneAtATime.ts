import { Prisma } from "@prisma/client";
import { prisma } from "../db/client";

// Runs what changes attendance one piece at a time. Otherwise two people, or a
// double click, could both check a day before either had changed it, and a month
// could be locked while a correction to it is being saved. The database sees to
// that between several servers. Within one, they wait here, because a
// transaction that waits in the database holds a connection the first one may
// need to finish.
let last: Promise<unknown> = Promise.resolve();
export function oneAtATime<T>(companyId: string, work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  const turn = last.then(() =>
    prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`attendance ${companyId}`}, 0))`;
        return work(tx);
      },
      { maxWait: 10_000, timeout: 120_000 }
    )
  );
  last = turn.catch(() => undefined);
  return turn;
}
