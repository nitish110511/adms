export const PLACEHOLDER = "nonexistent-id-00000000000000000";

export interface Endpoint {
  method: "get" | "post" | "patch" | "delete";
  path: string;
}

// Every /api/admin/* route that needs a session. Used to check that no session
// is refused (authRequired.spec.ts) and that managers are (managerRole.spec.ts).
export const PROTECTED_ENDPOINTS: Endpoint[] = [
  // auth.ts
  { method: "get", path: "/api/admin/auth/me" },
  { method: "patch", path: "/api/admin/auth/me/password" },
  // companies.ts
  { method: "get", path: "/api/admin/companies/options" },
  { method: "get", path: "/api/admin/companies" },
  { method: "get", path: `/api/admin/companies/${PLACEHOLDER}` },
  { method: "post", path: "/api/admin/companies" },
  { method: "patch", path: `/api/admin/companies/${PLACEHOLDER}` },
  { method: "delete", path: `/api/admin/companies/${PLACEHOLDER}` },
  // adminUsers.ts
  { method: "get", path: "/api/admin/admin-users" },
  { method: "post", path: "/api/admin/admin-users" },
  { method: "patch", path: `/api/admin/admin-users/${PLACEHOLDER}` },
  { method: "delete", path: `/api/admin/admin-users/${PLACEHOLDER}` },
  { method: "post", path: `/api/admin/admin-users/${PLACEHOLDER}/reset-password` },
  // devices.ts
  { method: "get", path: "/api/admin/devices/unregistered-pings" },
  { method: "delete", path: `/api/admin/devices/unregistered-pings/${PLACEHOLDER}` },
  { method: "post", path: "/api/admin/devices/unregistered-pings/delete-bulk" },
  { method: "get", path: "/api/admin/devices/options" },
  { method: "post", path: "/api/admin/devices/claim" },
  { method: "get", path: "/api/admin/devices" },
  { method: "get", path: `/api/admin/devices/${PLACEHOLDER}` },
  { method: "post", path: "/api/admin/devices" },
  { method: "patch", path: `/api/admin/devices/${PLACEHOLDER}` },
  { method: "post", path: `/api/admin/devices/${PLACEHOLDER}/test-webhook` },
  { method: "post", path: `/api/admin/devices/${PLACEHOLDER}/commands` },
  { method: "get", path: `/api/admin/devices/${PLACEHOLDER}/commands` },
  { method: "get", path: `/api/admin/devices/${PLACEHOLDER}/raw-logs` },
  { method: "get", path: `/api/admin/devices/${PLACEHOLDER}/raw-logs/${PLACEHOLDER}` },
  { method: "delete", path: `/api/admin/devices/${PLACEHOLDER}/raw-logs/${PLACEHOLDER}` },
  { method: "post", path: `/api/admin/devices/${PLACEHOLDER}/raw-logs/delete-bulk` },
  { method: "delete", path: `/api/admin/devices/${PLACEHOLDER}` },
  // punchRecords.ts
  { method: "get", path: "/api/admin/punch-records" },
  { method: "get", path: "/api/admin/punch-records/failed" },
  { method: "get", path: `/api/admin/punch-records/${PLACEHOLDER}/deliveries` },
  { method: "post", path: `/api/admin/punch-records/${PLACEHOLDER}/retry` },
  { method: "post", path: "/api/admin/punch-records/retry-bulk" },
  { method: "delete", path: `/api/admin/punch-records/${PLACEHOLDER}` },
  { method: "post", path: "/api/admin/punch-records/delete-bulk" },
  // rawRequests.ts
  { method: "get", path: "/api/admin/raw-requests" },
  { method: "post", path: "/api/admin/raw-requests/delete-bulk" },
  { method: "get", path: `/api/admin/raw-requests/${PLACEHOLDER}` },
  { method: "delete", path: `/api/admin/raw-requests/${PLACEHOLDER}` },
  // attendance.ts
  { method: "get", path: "/api/admin/attendance" },
  { method: "get", path: "/api/admin/attendance/export" },
  { method: "get", path: "/api/admin/attendance/settings" },
  { method: "patch", path: "/api/admin/attendance/settings" },
  { method: "get", path: `/api/admin/attendance/people/${PLACEHOLDER}` },
  { method: "post", path: `/api/admin/attendance/people/${PLACEHOLDER}/changes` },
  { method: "delete", path: `/api/admin/attendance/people/${PLACEHOLDER}/changes/${PLACEHOLDER}` },
  // corrections.ts
  { method: "get", path: "/api/admin/attendance/corrections" },
  { method: "get", path: "/api/admin/attendance/corrections/day" },
  { method: "post", path: "/api/admin/attendance/corrections" },
  { method: "delete", path: `/api/admin/attendance/corrections/${PLACEHOLDER}` },
  { method: "post", path: "/api/admin/attendance/corrections/decide" },
  // attendanceMonths.ts
  { method: "get", path: "/api/admin/attendance/months" },
  { method: "get", path: "/api/admin/attendance/months/2026-12" },
  { method: "post", path: "/api/admin/attendance/months/2026-12/lock" },
  { method: "post", path: "/api/admin/attendance/months/2026-12/unlock" },
  // people.ts
  { method: "get", path: "/api/admin/people" },
  { method: "post", path: "/api/admin/people" },
  { method: "patch", path: `/api/admin/people/${PLACEHOLDER}` },
  { method: "delete", path: `/api/admin/people/${PLACEHOLDER}` },
  { method: "post", path: "/api/admin/people/group" },
  { method: "post", path: "/api/admin/people/shift" },
  { method: "post", path: "/api/admin/people/send" },
  { method: "post", path: "/api/admin/people/load" },
  { method: "get", path: "/api/admin/people/export" },
  { method: "post", path: "/api/admin/people/import/check" },
  { method: "post", path: "/api/admin/people/import" },
  { method: "get", path: "/api/admin/groups" },
  { method: "patch", path: "/api/admin/groups" },
  // webhookTemplates.ts
  { method: "get", path: "/api/admin/webhook-templates" },
  // settings.ts
  { method: "get", path: "/api/admin/settings" },
  { method: "patch", path: "/api/admin/settings" },
  { method: "post", path: "/api/admin/settings/smtp/test" },
];
