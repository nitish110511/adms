import type { ReactNode } from "react";
import type { CorrectionRecord } from "../api";
import { describeCorrection } from "../utils/attendance";
import { formatDateTime } from "../utils/dateFormat";

const STATUS: Record<CorrectionRecord["status"], { label: string; badge: string }> = {
  PENDING: { label: "Waiting", badge: "badge-pending" },
  APPROVED: { label: "Approved", badge: "badge-delivered" },
  REJECTED: { label: "Rejected", badge: "badge-failed" },
  WITHDRAWN: { label: "Withdrawn", badge: "badge-not_applicable" },
  UNDONE: { label: "Undone", badge: "badge-not_applicable" },
};

interface Props {
  correction: CorrectionRecord;
  // Who and which day, where that isn't clear from around it.
  heading?: ReactNode;
  children?: ReactNode;
}

// One correction or request: what it does, why, and who did what with it.
export default function CorrectionItem({ correction: c, heading, children }: Props) {
  // An admin's own correction was never waiting, so it has nothing to say.
  const status = c.status === "APPROVED" && !c.decidedBy ? null : STATUS[c.status];
  return (
    <li className={c.status === "UNDONE" || c.status === "WITHDRAWN" ? "correction past" : "correction"}>
      {heading}
      <div>
        <strong>{describeCorrection(c)}</strong>{" "}
        {status && <span className={`badge ${status.badge}`}>{status.label}</span>}
      </div>
      <div>{c.reason}</div>
      <div className="muted">
        {c.requestedBy}, {formatDateTime(c.requestedAt)}
        {c.decidedBy && (
          <>
            <br />
            {c.status === "REJECTED" ? "Rejected" : "Approved"} by {c.decidedBy}, {formatDateTime(c.decidedAt!)}
            {c.decisionNote && `: ${c.decisionNote}`}
          </>
        )}
        {c.closedBy && (
          <>
            <br />
            {c.status === "WITHDRAWN" ? "Withdrawn" : "Undone"} by {c.closedBy}, {formatDateTime(c.closedAt!)}
          </>
        )}
      </div>
      {children}
    </li>
  );
}
