import type { AdminRole, PersonDevice, PersonLevel, SendResult, SkipReason } from "../api";

export const ROLE_LABELS: Record<AdminRole, string> = {
  SUPER_ADMIN: "Super admin",
  COMPANY_ADMIN: "Company admin",
  MANAGER: "Manager",
};

export const LEVELS: { id: PersonLevel; label: string }[] = [
  { id: "WORKER", label: "Worker" },
  { id: "MANAGER", label: "Manager" },
];

const SKIPPED_BECAUSE: Record<SkipReason, (device: string) => string> = {
  NOT_LOADED: (device) => `the people on ${device} haven't been read yet`,
  ADMIN: (device) => `can manage ${device}, so change that on the device itself`,
  UNKNOWN: (device) => `${device} didn't say what rights they have there`,
  NO_NAME: () => "no name yet",
};

// Who was left out and why, or null when everyone went.
export function describeSkipped({ skipped }: SendResult): string | null {
  if (skipped.length === 0) return null;
  const pins = new Map<string, string[]>();
  for (const { pin, device, reason } of skipped) {
    const because = SKIPPED_BECAUSE[reason](device);
    pins.set(because, [...(pins.get(because) ?? []), pin]);
  }
  return `Not sent: ${Array.from(pins, ([because, list]) => `PIN ${list.join(", ")} (${because})`).join("; ")}.`;
}

// How someone stands with one device, for a badge and its hover text.
export function deviceState({ on, sync }: PersonDevice): { badge: string; note: string | null; hint: string } {
  if (sync?.state === "REFUSED") {
    const code = sync.code === null ? "" : ` (code ${sync.code})`;
    return { badge: "badge-failed", note: "refused", hint: `The device refused them${code}` };
  }
  if (sync) {
    const hint =
      sync.state === "WAITING"
        ? "Goes to the device the next time it connects, usually within a minute"
        : "Sent. The device hasn't confirmed it yet";
    return { badge: "badge-info", note: "waiting", hint };
  }
  return { badge: on ? "badge-delivered" : "badge-not_applicable", note: null, hint: "On this device" };
}
