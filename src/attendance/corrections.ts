import { AttendanceCorrection, Prisma } from "@prisma/client";
import { prisma } from "../db/client";
import { DirectoryPerson, loadDirectory } from "../people/directory";
import { AttendanceStatus, DAY, isoDate, MINUTE, plannedMinutes, SetResult } from "./calculate";
import { clockText, DayDetail, dayKey, DayRef, loadDays, timeInDay } from "./days";

// Changes to attendance made by hand. An admin's apply at once. A manager's are
// requests, which change nothing until an admin approves them.

export type Change =
  // Times of day, like "17:30".
  | { kind: "ADD_PUNCH"; times: string[] }
  | { kind: "IGNORE_PUNCH"; time: number }
  // Hours include the overtime. Null means what the person's own shift comes to.
  | { kind: "SET_RESULT"; result: SetResult; hours: number | null; overtimeMinutes: number | null };

// A day that stayed as it was, and why.
export interface Refusal extends DayRef {
  // The request it was about, when deciding.
  id?: string;
  name: string | null;
  problem: string;
}

type Tx = Prisma.TransactionClient;
type Row = Prisma.AttendanceCorrectionCreateManyInput;

// One writer at a time. Otherwise two people, or a double click, could both
// check a day before either had changed it. The database sees to that between
// several servers. Within one, they wait here, because a transaction that waits
// in the database holds a connection the first one may need to finish.
let last: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(companyId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
  const turn = last.then(() =>
    prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`attendance ${companyId}`}, 0))`;
        return work(tx);
      },
      { maxWait: 10_000, timeout: 60_000 }
    )
  );
  last = turn.catch(() => undefined);
  return turn;
}

// Why nothing can be corrected on a day, or null.
export function closedBecause(day: DayDetail): string | null {
  if (!day.shift) return "They aren't tracked on this day";
  if (day.start > day.now) return "This day hasn't started yet";
  return null;
}

const RESULT_SET = "The result of this day was set by hand, so its punches don't count. Undo that first";

function cantAdd(day: DayDetail, time: number): string | null {
  if (day.resultSet) return RESULT_SET;
  if (time > day.now) return `${clockText(time)} hasn't come yet`;
  // A punch has seconds and a time typed in doesn't, so "the same" is a minute.
  const gap = Math.max(day.repeatMinutes * MINUTE, MINUTE - 1);
  const near = day.punches.find((p) => p.state !== "IGNORED" && Math.abs(p.time - time) <= gap);
  if (!near) return null;
  const repeat = day.repeatMinutes > 0 ? `, and a second one within ${day.repeatMinutes} minutes doesn't count` : "";
  return `There is already a punch at ${clockText(near.time)}${repeat}`;
}

function cantIgnore(day: DayDetail, time: number): string | null {
  if (day.resultSet) return RESULT_SET;
  const punch = day.punches.find((p) => p.time === time);
  if (!punch) return "That punch isn't part of this day";
  if (punch.device === null) return "That punch was added by hand. Undo that correction instead";
  return punch.state === "COUNTED" ? null : `The punch at ${clockText(time)} is already ignored`;
}

// When one time is added for several people, it is for those who lack it. On
// anyone else's finished day it would only make a punch go missing.
function unpaired(day: DayDetail, added: number): string | null {
  const counted = day.punches.filter((p) => p.state === "COUNTED").length;
  if (day.now < day.end || counted % 2 === 0) return null;
  return counted === added ? "They have no other punch on this day" : "Their punches are already complete";
}

// What a day needs for a change, or why it can't be made. Notes the change on
// the day too, so the next one is checked against it.
function plan(
  day: DayDetail,
  change: Change,
  several: boolean
): Pick<Row, "kind" | "punchTime" | "result" | "hours" | "overtimeMinutes">[] | string {
  const closed = closedBecause(day);
  if (closed) return closed;

  if (change.kind === "ADD_PUNCH") {
    const rows = [];
    for (const clock of change.times) {
      const time = timeInDay(day, clock);
      if (time === null) {
        return `${clock} isn't part of this day, which runs from ${clockText(day.start)} to ${clockText(day.end)}`;
      }
      const problem = cantAdd(day, time);
      if (problem) return problem;
      day.punches.push({ time, device: null, state: "COUNTED" });
      rows.push({ kind: change.kind, punchTime: new Date(time) });
    }
    return (several && unpaired(day, rows.length)) || rows;
  }
  if (change.kind === "IGNORE_PUNCH") {
    return cantIgnore(day, change.time) ?? [{ kind: change.kind, punchTime: new Date(change.time) }];
  }
  const { kind, result } = change;
  if (result === "ABSENT" || result === "WEEKLY_OFF") return [{ kind, result }];
  const planned = plannedMinutes(day.shift!) / 60;
  const hours = change.hours ?? (result === "HALF_DAY" ? planned / 2 : planned);
  return [{ kind, result, hours: Math.round(hours * 100) / 100, overtimeMinutes: change.overtimeMinutes || null }];
}

// A day has one result, so a new one takes the place of the last.
function replaceResult(tx: Tx, companyId: string, { pin, date }: { pin: string; date: Date }, by: string) {
  return tx.attendanceCorrection.updateMany({
    where: { companyId, pin, date, kind: "SET_RESULT", status: "APPROVED" },
    data: { status: "UNDONE", closedBy: by, closedAt: new Date() },
  });
}

export async function addCorrections(input: {
  companyId: string;
  // The groups a manager may correct. Undefined for an admin.
  groupIds?: string[];
  days: DayRef[];
  change: Change;
  reason: string;
  by: string;
}): Promise<{ saved: number; refused: Refusal[] }> {
  const { companyId, groupIds, change, reason, by } = input;
  const isRequest = groupIds !== undefined;
  return oneAtATime(companyId, async (tx) => {
    const days = await loadDays(companyId, input.days, groupIds);
    const waiting = isRequest
      ? await tx.attendanceCorrection.findMany({
          where: { companyId, status: "PENDING", kind: change.kind, pin: { in: input.days.map((d) => d.pin) } },
        })
      : [];

    const refused: Refusal[] = [];
    const rows: Row[] = [];
    for (const day of days.values()) {
      const { pin, name } = day;
      const date = new Date(day.date);
      const planned = plan(day, change, input.days.length > 1);
      const asked =
        typeof planned !== "string" &&
        waiting.some(
          (w) =>
            w.pin === pin &&
            w.date.getTime() === date.getTime() &&
            planned.some((p) => w.punchTime?.getTime() === (p.punchTime as Date | undefined)?.getTime())
        );
      if (typeof planned === "string" || asked) {
        refused.push({
          pin,
          name,
          date: day.date,
          problem: asked ? "This was already requested" : (planned as string),
        });
        continue;
      }
      if (!isRequest && change.kind === "SET_RESULT") await replaceResult(tx, companyId, { pin, date }, by);
      for (const p of planned) {
        rows.push({ ...p, companyId, pin, date, reason, requestedBy: by, status: isRequest ? "PENDING" : "APPROVED" });
      }
    }
    await tx.attendanceCorrection.createMany({ data: rows });
    return { saved: days.size - refused.length, refused };
  });
}

const refOf = ({ pin, date }: AttendanceCorrection): DayRef => ({ pin, date: isoDate(date.getTime()) });

// Whether a request can still be carried out, on the day as it is now.
function outdated(day: DayDetail, request: AttendanceCorrection): string | null {
  const closed = closedBecause(day);
  if (closed || request.kind === "SET_RESULT") return closed;
  const time = request.punchTime!.getTime();
  if (time < day.start || time >= day.end)
    return "Their shift has changed since, and this punch no longer belongs here";
  return request.kind === "ADD_PUNCH" ? cantAdd(day, time) : cantIgnore(day, time);
}

// Approves or rejects requests. Those that no longer fit stay as they are, for
// the admin to reject.
export async function decideRequests(input: {
  companyId: string;
  ids: string[];
  approve: boolean;
  note: string | null;
  by: string;
}): Promise<{ decided: number; refused: Refusal[] }> {
  const { companyId, ids, approve, note, by } = input;
  return oneAtATime(companyId, async (tx) => {
    const requests = await tx.attendanceCorrection.findMany({
      where: { companyId, id: { in: ids }, status: "PENDING" },
      orderBy: [{ requestedAt: "asc" }, { id: "asc" }],
    });
    const days = approve ? await loadDays(companyId, requests.map(refOf)) : null;
    const refused: Refusal[] = [];
    for (const request of requests) {
      if (days) {
        const ref = refOf(request);
        const day = days.get(dayKey(ref));
        const problem = day ? outdated(day, request) : "This person is no longer in the list of people";
        if (problem) {
          refused.push({ id: request.id, ...ref, name: day?.name ?? null, problem });
          continue;
        }
        const time = request.punchTime?.getTime();
        // Noted on the day too, for the next request about it.
        if (request.kind === "SET_RESULT") {
          await replaceResult(tx, companyId, request, by);
          day!.resultSet = true;
        } else if (request.kind === "ADD_PUNCH") {
          day!.punches.push({ time: time!, device: null, state: "COUNTED" });
        } else {
          day!.punches.find((p) => p.time === time)!.state = "IGNORED";
        }
      }
      await tx.attendanceCorrection.update({
        where: { id: request.id },
        data: {
          status: approve ? "APPROVED" : "REJECTED",
          decidedBy: by,
          decidedAt: new Date(),
          decisionNote: note,
        },
      });
    }
    return { decided: requests.length - refused.length, refused };
  });
}

// An admin undoes a correction that applies. A manager withdraws a request of
// their own that still waits. False if there is no such thing any more.
export async function takeBack(input: {
  companyId: string;
  id: string;
  by: string;
  isManager: boolean;
}): Promise<boolean> {
  const { companyId, id, by, isManager } = input;
  return oneAtATime(companyId, async (tx) => {
    const { count } = await tx.attendanceCorrection.updateMany({
      where: { id, companyId, ...(isManager ? { status: "PENDING", requestedBy: by } : { status: "APPROVED" }) },
      data: { status: isManager ? "WITHDRAWN" : "UNDONE", closedBy: by, closedAt: new Date() },
    });
    return count > 0;
  });
}

// Everything ever corrected or asked for on a day, oldest first.
export function historyOf(companyId: string, day: DayDetail): Promise<AttendanceCorrection[]> {
  return prisma.attendanceCorrection.findMany({
    where: {
      companyId,
      pin: day.pin,
      // By punch as well: after a change of shift, one entered for the day
      // before can count here.
      OR: [{ date: new Date(day.date) }, { punchTime: { gte: new Date(day.start), lt: new Date(day.end) } }],
    },
    orderBy: [{ requestedAt: "asc" }, { id: "asc" }],
  });
}

const DECIDED_SHOWN = 30 * DAY;
const MAX_DECIDED = 100;

export interface ListedRequest {
  request: AttendanceCorrection;
  person: DirectoryPerson;
  // For one that waits: the day as it is without it.
  day: { status: AttendanceStatus; punches: number[] } | null;
}

// Requests from managers: those that wait, oldest first, and then what was
// decided lately.
export async function listRequests(companyId: string, groupIds?: string[]): Promise<ListedRequest[]> {
  const [waiting, decided] = await Promise.all([
    prisma.attendanceCorrection.findMany({
      where: { companyId, status: "PENDING" },
      orderBy: [{ requestedAt: "asc" }, { id: "asc" }],
    }),
    prisma.attendanceCorrection.findMany({
      where: { companyId, decidedAt: { gte: new Date(Date.now() - DECIDED_SHOWN) } },
      orderBy: [{ decidedAt: "desc" }, { id: "asc" }],
      take: MAX_DECIDED,
    }),
  ]);
  const requests = [...waiting, ...decided];
  const pins = Array.from(new Set(requests.map((r) => r.pin)));
  const [{ people }, days] = await Promise.all([
    loadDirectory({ companyId, pins, groupIds }),
    loadDays(companyId, waiting.map(refOf), groupIds),
  ]);
  return requests.flatMap((request) => {
    const person = people.get(request.pin);
    if (!person) return [];
    const row = request.status === "PENDING" ? days.get(dayKey(refOf(request)))?.row : null;
    return [{ request, person, day: row ? { status: row.status, punches: row.punches } : null }];
  });
}

// How many requests wait for an admin.
export async function countWaiting(companyId: string, groupIds?: string[]): Promise<number> {
  if (!groupIds) return prisma.attendanceCorrection.count({ where: { companyId, status: "PENDING" } });
  const [waiting, own] = await Promise.all([
    prisma.attendanceCorrection.findMany({ where: { companyId, status: "PENDING" }, select: { pin: true } }),
    prisma.person.findMany({ where: { companyId, groupId: { in: groupIds } }, select: { pin: true } }),
  ]);
  const pins = new Set(own.map((p) => p.pin));
  return waiting.filter((w) => pins.has(w.pin)).length;
}
