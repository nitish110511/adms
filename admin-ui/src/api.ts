const BASE = "/api/admin";

export class ApiError extends Error {
  status: number;
  details?: unknown;
  // Machine-readable reason some endpoints add (e.g. EMAIL_NOT_VERIFIED).
  code?: string;
  constructor(status: number, message: string, details?: unknown, code?: string) {
    super(message);
    this.status = status;
    this.details = details;
    this.code = code;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    ...init,
  });
  const isJson = res.headers.get("content-type")?.includes("application/json");
  const body = isJson ? await res.json().catch(() => null) : null;
  if (!res.ok) {
    throw new ApiError(res.status, body?.error ?? res.statusText, body?.details, body?.code);
  }
  return body as T;
}

const get = <T>(path: string) => request<T>(path);
const post = <T>(path: string, data?: unknown) =>
  request<T>(path, { method: "POST", body: data ? JSON.stringify(data) : undefined });
const patch = <T>(path: string, data?: unknown) =>
  request<T>(path, { method: "PATCH", body: data ? JSON.stringify(data) : undefined });
const del = <T>(path: string) => request<T>(path, { method: "DELETE" });

function buildQuery(params: Record<string, string | number | undefined>): string {
  const q = new URLSearchParams(
    Object.entries(params).filter(([, v]) => v !== undefined && v !== "") as [string, string][]
  ).toString();
  return q ? `?${q}` : "";
}

export interface PageParams {
  page?: number;
  pageSize?: number;
}

// Server-side datatable query: pagination + sort + free-text search. The
// backend ignores a sortBy it doesn't recognise (see src/utils/datatable.ts).
export interface TableParams extends PageParams {
  sortBy?: string;
  sortDir?: "asc" | "desc";
  search?: string;
}

// Public - no session required, so the login/signup screens can show it too.
export function getVersion() {
  return get<{ version: string }>("/version");
}

export interface Paginated<T> {
  total: number;
  page: number;
  pageSize: number;
}

// A manager only sees the attendance of their own groups.
export type AdminRole = "SUPER_ADMIN" | "COMPANY_ADMIN" | "MANAGER";

export interface AdminUserSummary {
  id: string;
  email: string;
  role: AdminRole;
  companyId: string | null;
  mustChangePassword: boolean;
  // Only on the admin-users list.
  emailVerified?: boolean;
  emailVerifiedAt?: string | null;
  createdAt?: string;
  // The groups a manager sees.
  groups?: { id: string; name: string }[];
}

export interface Company {
  id: string;
  name: string;
  slug: string;
  createdAt: string;
  updatedAt: string;
  _count?: { devices: number; adminUsers: number };
}

export interface CompanyOption {
  id: string;
  name: string;
  slug: string;
}

export interface Device {
  id: string;
  companyId: string;
  serialNumber: string;
  label: string | null;
  status: "UNKNOWN" | "ONLINE" | "OFFLINE";
  lastSeenAt: string | null;
  webhookUrl?: string | null;
  webhookUrlMasked?: string | null;
  webhookSecret?: string | null;
  webhookEnabled: boolean;
  webhookHeaders?: Record<string, string> | null;
  webhookBodyTemplate?: unknown | null;
  // Absent in list responses (masked out); when present (detail view),
  // always a real string - mandatory on every device now.
  deviceSecret?: string;
  // Mandatory on every device now - always a real IANA zone name.
  timezone: string;
  createdAt: string;
  company?: { id: string; name: string; slug: string };
}

export interface DeviceOption {
  id: string;
  serialNumber: string;
  label: string | null;
  companyId: string;
}

export interface DeviceCommandLog {
  id: string;
  command: string;
  status: "PENDING" | "SENT" | "ACKED" | "FAILED";
  response: string | null;
  createdAt: string;
  sentAt: string | null;
  ackedAt: string | null;
}

export interface DeviceRawLog {
  id: string;
  deviceId: string;
  endpoint: string;
  method: string;
  table: string | null;
  query: string | null;
  headers: string | null;
  createdAt: string;
  bodySize: number;
}

// Single-entry fetch includes the (potentially large) body, which the list omits.
export type DeviceRawLogDetail = Omit<DeviceRawLog, "bodySize"> & { rawBody: string | null };

export interface RawRequestLog {
  id: string;
  serialNumber: string | null;
  endpoint: string;
  method: string;
  query: string | null;
  headers: string | null;
  createdAt: string;
  bodySize: number;
}

// Single-entry fetch includes the (potentially large) body, which the list omits.
export type RawRequestLogDetail = Omit<RawRequestLog, "bodySize"> & { rawBody: string | null };

export interface PlatformSettings {
  id: string;
  dataRetentionDays: number;
  // Null: punches are kept as long as everything else.
  punchRetentionDays: number | null;
  webhookMaxAttempts: number;
  webhookTimeoutMs: number;
  signupsEnabled: boolean;
  publicBaseUrl: string | null;
  smtpHost: string | null;
  smtpPort: number | null;
  smtpSecurity: SmtpSecurity | null;
  smtpUser: string | null;
  smtpFromEmail: string | null;
  smtpFromName: string | null;
  // Secrets are never returned, only whether they're set.
  smtpPasswordSet: boolean;
  turnstileSiteKey: string | null;
  turnstileSecretKeySet: boolean;
  // SMTP and public URL both set - required for public signups.
  mailConfigured: boolean;
  updatedAt: string;
}

export type SmtpSecurity = "ssl" | "starttls" | "none";

export interface SmtpFields {
  smtpHost: string | null;
  smtpPort: number | null;
  smtpSecurity: SmtpSecurity | null;
  smtpUser: string | null;
  // Omit to keep the stored password; null clears it.
  smtpPassword?: string | null;
  smtpFromEmail: string | null;
  smtpFromName: string | null;
}

export interface SettingsUpdate extends Partial<SmtpFields> {
  dataRetentionDays?: number;
  punchRetentionDays?: number | null;
  webhookMaxAttempts?: number;
  webhookTimeoutMs?: number;
  signupsEnabled?: boolean;
  publicBaseUrl?: string | null;
  turnstileSiteKey?: string | null;
  // Omit to keep the stored key; null clears it.
  turnstileSecretKey?: string | null;
}

export interface WebhookTemplate {
  id: string;
  name: string;
  description: string;
  urlPlaceholder: string;
  headers: Record<string, string>;
  bodyTemplate: unknown;
  helpText: string;
}

export interface TestWebhookResult {
  sentBody: unknown;
  sentHeaders: Record<string, string>;
  result: {
    success: boolean;
    statusCode: number | null;
    responseBody: string | null;
    error: string | null;
  };
}

export interface PunchRecord {
  id: string;
  deviceId: string;
  devicePin: string;
  // The name saved on the device for this PIN; null if it never reported one.
  personName: string | null;
  punchTime: string;
  punchTimeUtc: string | null;
  status: number;
  verifyMode: number;
  workCode: string | null;
  rawLine: string;
  receivedAt: string;
  webhookDelivered: boolean;
  webhookAttempts: number;
  nextAttemptAt: string;
  lastWebhookError: string | null;
  webhookDeliveredAt: string | null;
  webhookHeld: boolean;
  webhookStatus: "delivered" | "pending" | "failed" | "not_applicable";
  // Whether the owning device currently has an active (enabled + URL set)
  // webhook - drives whether "Retry now" is clickable, since retrying
  // without one just queues the record without the worker ever picking it
  // back up.
  canRetry: boolean;
  device?: { id: string; serialNumber: string; label: string | null; companyId: string };
}

export interface WebhookDelivery {
  id: string;
  punchRecordId: string;
  url: string;
  attempt: number;
  statusCode: number | null;
  responseBody: string | null;
  delivered: boolean;
  error: string | null;
  // Null on deliveries recorded before this was captured - nothing to
  // backfill them with, the request they made is simply gone.
  requestBody: string | null;
  requestHeaders: string | null;
  createdAt: string;
}

export type AttendanceStatus =
  | "AT_WORK"
  | "OUT_NOW"
  | "NOT_IN"
  | "PRESENT"
  | "HALF_DAY"
  | "SHORT_DAY"
  | "ABSENT"
  | "MISSING_PUNCH"
  | "WEEKLY_OFF"
  | "HOLIDAY";

// Times are the device's own clock, as milliseconds with the digits in UTC
// (like PunchRecord.punchTime) - format them with { utc: true }.
export interface AttendanceDay {
  date: string;
  pin: string;
  name: string | null;
  groupId: string | null;
  group: string | null;
  level: PersonLevel;
  shift: string;
  punches: number[];
  // On a shift where only the first and last punch count, those between them.
  between: number[];
  firstIn: number | null;
  lastOut: number | null;
  hours: number | null;
  lateMinutes: number | null;
  earlyMinutes: number | null;
  overtimeMinutes: number | null;
  status: AttendanceStatus;
  dayOff: "WEEKLY_OFF" | "HOLIDAY" | null;
  holidayName: string | null;
  // Changes made by hand that apply, newest first.
  corrections: AppliedCorrection[];
  // Requests for this day that nobody has decided yet.
  waiting: number;
}

export type SetResult = "PRESENT" | "HALF_DAY" | "ABSENT" | "WEEKLY_OFF";

export type AppliedCorrection = {
  id: string;
  date: string;
  reason: string;
  by: string;
  // Set when it began as a manager's request.
  approvedBy: string | null;
} & (
  | { kind: "ADD_PUNCH" | "IGNORE_PUNCH"; time: number }
  | { kind: "SET_RESULT"; result: SetResult; hours: number | null; overtimeMinutes: number | null }
);

// One line in the history of corrections and requests.
export interface CorrectionRecord {
  id: string;
  pin: string;
  date: string;
  kind: AppliedCorrection["kind"];
  time: number | null;
  result: SetResult | null;
  hours: number | null;
  overtimeMinutes: number | null;
  reason: string;
  status: "PENDING" | "APPROVED" | "REJECTED" | "WITHDRAWN" | "UNDONE";
  requestedBy: string;
  requestedAt: string;
  // Null when an admin made the correction directly.
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  closedBy: string | null;
  closedAt: string | null;
}

export interface CorrectionRequest extends CorrectionRecord {
  name: string | null;
  group: string | null;
  // For one that waits: the day as it is without it.
  day: { status: AttendanceStatus; punches: number[] } | null;
}

export interface AttendanceDayDetail {
  pin: string;
  name: string | null;
  date: string;
  // Null while they aren't tracked.
  shift: { name: string; hours: number } | null;
  // Punches from start up to end belong to this day.
  start: number;
  end: number;
  // No device: added by hand, or the punch record was deleted since.
  punches: {
    time: number;
    byHand: boolean;
    device: string | null;
    state: "COUNTED" | "REPEATED" | "BETWEEN" | "IGNORED";
  }[];
  // Null when the day isn't in the list, e.g. before their first punch.
  row: Omit<AttendanceDay, "groupId" | "group" | "level" | "waiting"> | null;
  // Why nothing can be corrected on it, if so.
  closed: string | null;
  history: CorrectionRecord[];
}

// Times of day are "HH:MM". Null hours: what each person's own shift comes to.
export type CorrectionChange =
  | { kind: "ADD_PUNCH"; times: string[] }
  | { kind: "IGNORE_PUNCH"; time: number }
  | { kind: "SET_RESULT"; result: SetResult; hours: number | null; overtimeHours: number | null };

export interface CorrectionRefusal {
  // The request, when deciding.
  id?: string;
  pin: string;
  name: string | null;
  date: string;
  problem: string;
}

export interface AttendanceTotals {
  pin: string;
  name: string | null;
  group: string | null;
  level: PersonLevel;
  shift: string;
  present: number;
  halfDay: number;
  shortDay: number;
  absent: number;
  missingPunch: number;
  daysOff: number;
  workedOnDayOff: number;
  lateDays: number;
  earlyDays: number;
  overtimeHours: number;
  hours: number;
  correctedDays: number;
}

export interface AttendanceQuery extends TableParams {
  companyId: string;
  pin?: string;
  // "none" for people without a group.
  groupId?: string;
  from: string;
  to: string;
  status?: string;
}

export interface AttendanceSummary {
  // For the whole selection, whatever the status filter says.
  counts: Record<AttendanceStatus, number>;
  // Requests that wait, whatever the dates.
  waiting: number;
  punchesKeptDays: number;
  // Punches up to this date were deleted. Null if none ever were.
  punchesDeletedTo: string | null;
  // The locked months among the chosen dates.
  locks: ({ month: string } & MonthLock)[];
}

export interface MonthLock {
  by: string;
  at: string;
  // Punches that arrived too late to be in its figures.
  latePunches: number;
}

// Months are written "2026-12".
export interface AttendanceMonth {
  month: string;
  lock: MonthLock | null;
  lockableFrom: string;
  // Whether that day has come.
  over: boolean;
  // Oldest first.
  events: { locked: boolean; by: string; at: string; reason: string | null }[];
}

// What locking a month would keep, or unlocking it would lose.
export interface MonthCheck {
  people: number;
  days: number;
  counts: Partial<Record<AttendanceStatus, number>>;
  // Punches up to this date were deleted before.
  deletedTo: string | null;
  // Why it can't be locked.
  problem: string | null;
  // For a locked month: days whose punches were deleted since.
  daysLost: number;
}

export interface AttendanceShift {
  // Null for a shift that hasn't been saved yet.
  id: string | null;
  name: string;
  start: string;
  end: string;
  breakStart: string | null;
  breakEnd: string | null;
  fullDayHours: number;
  halfDayHours: number;
  graceMinutes: number;
  weeklyOff: number[];
  // Only the first and the last punch of a day count.
  firstLastOnly: boolean;
  isDefault: boolean;
}

export interface AttendanceSettings {
  companyId: string;
  // False while the company is still on the starting values.
  saved: boolean;
  repeatMinutes: number;
  holidays: { date: string; name: string }[];
  shifts: AttendanceShift[];
}

export interface AttendancePerson {
  companyId: string;
  pin: string;
  name: string | null;
  changes: { id: string; from: string; shiftId: string | null; shiftName: string | null }[];
  shifts: { id: string | null; name: string; isDefault: boolean }[];
}

export type PersonLevel = "WORKER" | "MANAGER";

export interface PersonGroup {
  id: string;
  name: string;
  people: number;
}

// Someone's place on one device. `sync` is what the last thing sent about them
// is waiting for, and null once the device has accepted it.
export interface PersonDevice {
  id: string;
  on: boolean;
  sync: { state: "WAITING" | "SENT" } | { state: "REFUSED"; code: number | null } | null;
}

export interface ListedPerson {
  companyId: string;
  pin: string;
  name: string | null;
  level: PersonLevel;
  group: { id: string; name: string } | null;
  // Null while they aren't tracked.
  shift: string | null;
  // The device's own clock, like AttendanceDay.
  lastPunch: number | null;
  devices: PersonDevice[];
}

export interface PeopleDevice {
  id: string;
  label: string;
  // Whether the device's own list of people is known. Nobody new can be sent
  // to it while it is UNREAD or LOADING. UNLISTED: asked, but got no list.
  people: "UNREAD" | "LOADING" | "READY" | "UNLISTED";
}

export interface PeopleList {
  people: ListedPerson[];
  total: number;
  nextPin: string | null;
  devices: PeopleDevice[];
}

export type SkipReason = "NOT_LOADED" | "ADMIN" | "UNKNOWN" | "NO_NAME";
export interface SendResult {
  queued: number;
  skipped: { pin: string; device: string; reason: SkipReason }[];
}

export interface PersonFields {
  name: string;
  groupId: string | null;
  level: PersonLevel;
  deviceIds: string[];
}

// One row of a list to import. Empty cells change nothing.
export interface ImportLine {
  pin: string;
  name: string;
  group: string;
  level: string;
  shift: string;
}

export interface ImportList {
  lines: ImportLine[];
  // The day from which the shifts in the list count.
  shiftsFrom: string;
  // Give people without a PIN the next free one.
  freePins: boolean;
}

// What a row would do. With a problem, it is left out.
export interface PlannedLine {
  pin: string | null;
  name: string | null;
  isNew: boolean;
  changes: { field: "name" | "group" | "level" | "shift"; from: string | null; to: string | null }[];
  problems: string[];
}

export interface ImportCheck {
  // In the order of the rows that were sent.
  lines: PlannedLine[];
  newGroups: string[];
  // Has to come back with the import, which saves exactly this and nothing else.
  key: string;
}

export const api = {
  login: (email: string, password: string) => post<{ user: AdminUserSummary }>("/auth/login", { email, password }),
  // Public - no session required.
  getSignupStatus: () => get<{ signupsEnabled: boolean; turnstileSiteKey: string | null; passwordResetEnabled: boolean }>(
      "/auth/signup-status"
    ),
  signup: (data: {
    companyName: string;
    slug: string;
    email: string;
    password: string;
    turnstileToken?: string;
    website?: string;
  }) => post<{ verificationRequired: true; email: string }>("/auth/signup", data),
  verifyEmail: (token: string) => post<{ user: AdminUserSummary }>("/auth/verify-email", { token }),
  resendVerification: (email: string, password: string) =>
    post<{ ok: true }>("/auth/resend-verification", { email, password }),
  forgotPassword: (email: string) => post<{ ok: true; message: string }>("/auth/forgot-password", { email }),
  resetPassword: (token: string, password: string) =>
    post<{ user: AdminUserSummary }>("/auth/reset-password", { token, password }),
  logout: () => post<{ ok: true }>("/auth/logout"),
  me: () => get<{ user: AdminUserSummary }>("/auth/me"),
  changePassword: (currentPassword: string, newPassword: string) =>
    patch<{ ok: true }>("/auth/me/password", { currentPassword, newPassword }),

  listCompanies: (params: TableParams = {}) =>
    get<{ companies: Company[] } & Paginated<Company>>(`/companies${buildQuery({ ...params })}`),
  listCompanyOptions: () => get<{ companies: CompanyOption[] }>("/companies/options"),
  createCompany: (data: { name: string; slug: string }) => post<{ company: Company }>("/companies", data),
  // slug is fixed at creation - changing it would orphan every device
  // already pointed at that URL - so only `name` can be patched.
  updateCompany: (id: string, data: { name: string }) => patch<{ company: Company }>(`/companies/${id}`, data),
  deleteCompany: (id: string) => del<{ ok: true }>(`/companies/${id}`),

  listAdminUsers: (params: { companyId?: string; role?: string } & TableParams = {}) =>
    get<{ adminUsers: AdminUserSummary[] } & Paginated<AdminUserSummary>>(`/admin-users${buildQuery({ ...params })}`),
  createAdminUser: (data: {
    email: string;
    password: string;
    role: AdminRole;
    companyId: string | null;
    groupIds?: string[];
  }) =>
    post<{ adminUser: AdminUserSummary }>("/admin-users", data),
  updateAdminUser: (id: string, data: Partial<{ email: string; role: AdminRole; companyId: string | null; groupIds: string[] }>) =>
    patch<{ adminUser: AdminUserSummary }>(`/admin-users/${id}`, data),
  deleteAdminUser: (id: string) => del<{ ok: true }>(`/admin-users/${id}`),
  resetAdminUserPassword: (id: string, newPassword: string) =>
    post<{ ok: true }>(`/admin-users/${id}/reset-password`, { newPassword }),

  listDevices: (params: { companyId?: string; status?: string } & TableParams = {}) =>
    get<{ devices: Device[] } & Paginated<Device>>(`/devices${buildQuery({ ...params })}`),
  listDeviceOptions: (companyId?: string) =>
    get<{ devices: DeviceOption[] }>(`/devices/options${buildQuery({ companyId })}`),
  getDevice: (id: string) => get<{ device: Device }>(`/devices/${id}`),
  updateDevice: (
    id: string,
    data: Partial<{
      label: string;
      deviceSecret: string;
      timezone: string;
      webhookUrl: string | null;
      webhookEnabled: boolean;
      webhookHeaders: Record<string, string> | null;
      webhookBodyTemplate: unknown | null;
      regenerateSecret: boolean;
    }>
  ) => patch<{ device: Device }>(`/devices/${id}`, data),
  deleteDevice: (id: string) => del<{ ok: true }>(`/devices/${id}`),
  testWebhook: (
    id: string,
    overrides: {
      url?: string;
      secret?: string | null;
      headers?: Record<string, string> | null;
      bodyTemplate?: unknown | null;
    }
  ) => post<TestWebhookResult>(`/devices/${id}/test-webhook`, overrides),
  listUnregisteredPings: (params: TableParams = {}) =>
    get<
      {
        pings: {
          serialNumber: string;
          pingCount: number;
          lastSeenAt: string;
          secret: string | null;
          companyId: string | null;
          company: { id: string; name: string; slug: string } | null;
        }[];
      } & Paginated<unknown>
    >(`/devices/unregistered-pings${buildQuery({ ...params })}`),
  claimDevice: (data: { serialNumber: string; companyId: string; label?: string; timezone: string }) =>
    post<{ device: Device }>("/devices/claim", data),
  deleteUnregisteredPing: (serialNumber: string) =>
    del<{ ok: true; deleted: number }>(`/devices/unregistered-pings/${encodeURIComponent(serialNumber)}`),
  deleteUnregisteredPingsBulk: (serialNumbers: string[]) =>
    post<{ ok: true; deleted: number }>("/devices/unregistered-pings/delete-bulk", { serialNumbers }),
  getDeviceRawLogs: (deviceId: string, params: { table?: string } & TableParams = {}) =>
    get<{ logs: DeviceRawLog[] } & Paginated<DeviceRawLog>>(
      `/devices/${deviceId}/raw-logs${buildQuery({ ...params })}`
    ),
  getDeviceRawLog: (deviceId: string, logId: string) =>
    get<{ log: DeviceRawLogDetail }>(`/devices/${deviceId}/raw-logs/${logId}`),
  sendDeviceCommand: (deviceId: string, command: string) =>
    post<{ command: DeviceCommandLog }>(`/devices/${deviceId}/commands`, { command }),
  listDeviceCommands: (deviceId: string) => get<{ commands: DeviceCommandLog[] }>(`/devices/${deviceId}/commands`),
  listWebhookTemplates: () => get<{ templates: WebhookTemplate[] }>("/webhook-templates"),

  listRawRequests: (params: { serialNumber?: string; endpoint?: string } & TableParams = {}) =>
    get<{ requests: RawRequestLog[] } & Paginated<RawRequestLog>>(`/raw-requests${buildQuery({ ...params })}`),

  getRawRequest: (id: string) => get<{ request: RawRequestLogDetail }>(`/raw-requests/${id}`),

  listPunchRecords: (params: Record<string, string | undefined>) => {
    const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v) as [string, string][]).toString();
    return get<{ records: PunchRecord[]; total: number; page: number; pageSize: number }>(
      `/punch-records${q ? `?${q}` : ""}`
    );
  },
  listFailedPunchRecords: (params: Record<string, string | undefined>) => {
    const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v) as [string, string][]).toString();
    return get<{ records: PunchRecord[]; total: number; page: number; pageSize: number }>(
      `/punch-records/failed${q ? `?${q}` : ""}`
    );
  },
  getDeliveries: (punchRecordId: string, params: PageParams = {}) =>
    get<{ punchRecord: PunchRecord; deliveries: WebhookDelivery[] } & Paginated<WebhookDelivery>>(
      `/punch-records/${punchRecordId}/deliveries${buildQuery({ page: params.page, pageSize: params.pageSize })}`
    ),
  retryPunchRecord: (id: string) => post<{ ok: true }>(`/punch-records/${id}/retry`),
  retryBulk: (ids: string[]) => post<{ ok: true; retried: number }>("/punch-records/retry-bulk", { ids }),
  deletePunchRecord: (id: string) => del<{ ok: true }>(`/punch-records/${id}`),
  deletePunchRecordsBulk: (ids: string[]) =>
    post<{ ok: true; deleted: number }>("/punch-records/delete-bulk", { ids }),

  listAttendanceDays: (params: AttendanceQuery) =>
    get<{ days: AttendanceDay[]; total: number } & AttendanceSummary>(`/attendance${buildQuery({ ...params })}`),
  listAttendanceTotals: (params: AttendanceQuery) =>
    get<{ totals: AttendanceTotals[]; total: number } & AttendanceSummary>(
      `/attendance${buildQuery({ ...params, view: "totals" })}`
    ),
  // A plain link: the browser downloads it with the session cookie.
  attendanceExportUrl: (view: "days" | "totals", params: AttendanceQuery) =>
    `${BASE}/attendance/export${buildQuery({ ...params, view })}`,
  getAttendanceSettings: (companyId?: string) =>
    get<{ settings: AttendanceSettings }>(`/attendance/settings${buildQuery({ companyId })}`),
  updateAttendanceSettings: (data: Omit<AttendanceSettings, "saved">) =>
    patch<{ settings: AttendanceSettings }>("/attendance/settings", data),
  getAttendancePerson: (companyId: string, pin: string) =>
    get<{ person: AttendancePerson }>(`/attendance/people/${encodeURIComponent(pin)}${buildQuery({ companyId })}`),
  addShiftChange: (companyId: string, pin: string, change: { from: string; shiftId: string | null }) =>
    post<{ person: AttendancePerson }>(`/attendance/people/${encodeURIComponent(pin)}/changes`, { companyId, ...change }),
  deleteShiftChange: (companyId: string, pin: string, id: string) =>
    del<{ person: AttendancePerson }>(
      `/attendance/people/${encodeURIComponent(pin)}/changes/${id}${buildQuery({ companyId })}`
    ),

  getAttendanceDay: (companyId: string, pin: string, date: string) =>
    get<{ day: AttendanceDayDetail }>(`/attendance/corrections/day${buildQuery({ companyId, pin, date })}`),
  // An admin's applies at once. A manager's is a request.
  addCorrections: (
    companyId: string,
    data: { days: { pin: string; date: string }[]; reason: string; change: CorrectionChange }
  ) => post<{ saved: number; refused: CorrectionRefusal[] }>("/attendance/corrections", { companyId, ...data }),
  // An admin undoes a correction, a manager withdraws a request of their own.
  takeBackCorrection: (companyId: string, id: string) =>
    del<{ ok: true }>(`/attendance/corrections/${id}${buildQuery({ companyId })}`),
  listCorrectionRequests: (companyId: string) =>
    get<{ requests: CorrectionRequest[] }>(`/attendance/corrections${buildQuery({ companyId })}`),
  decideRequests: (companyId: string, ids: string[], approve: boolean, note: string | null) =>
    post<{ decided: number; refused: CorrectionRefusal[] }>("/attendance/corrections/decide", {
      companyId,
      ids,
      approve,
      note,
    }),

  listAttendanceMonths: (companyId: string) =>
    get<{ months: AttendanceMonth[] }>(`/attendance/months${buildQuery({ companyId })}`),
  checkAttendanceMonth: (companyId: string, month: string) =>
    get<{ check: MonthCheck }>(`/attendance/months/${month}${buildQuery({ companyId })}`),
  lockMonth: (companyId: string, month: string, acceptGaps: boolean) =>
    post<{ ok: true }>(`/attendance/months/${month}/lock`, { companyId, acceptGaps }),
  unlockMonth: (companyId: string, month: string, reason: string, acceptLoss: boolean) =>
    post<{ ok: true }>(`/attendance/months/${month}/unlock`, { companyId, reason, acceptLoss }),

  listPeople: (params: { companyId: string; groupId?: string; level?: string } & TableParams) =>
    get<PeopleList>(`/people${buildQuery({ ...params })}`),
  addPerson: (companyId: string, data: PersonFields & { pin: string; shiftId: string | null }) =>
    post<{ sent: SendResult }>("/people", { companyId, ...data }),
  updatePerson: (companyId: string, pin: string, data: PersonFields) =>
    patch<{ sent: SendResult }>(`/people/${encodeURIComponent(pin)}`, { companyId, ...data }),
  removePerson: (companyId: string, pin: string) =>
    del<{ ok: true }>(`/people/${encodeURIComponent(pin)}${buildQuery({ companyId })}`),
  setPeopleGroup: (companyId: string, pins: string[], groupId: string | null) =>
    post<{ changed: number }>("/people/group", { companyId, pins, groupId }),
  setPeopleShift: (companyId: string, pins: string[], change: { from: string; shiftId: string | null }) =>
    post<{ changed: number }>("/people/shift", { companyId, pins, ...change }),
  sendPeople: (companyId: string, pins: string[], deviceIds: string[]) =>
    post<{ sent: SendResult }>("/people/send", { companyId, pins, deviceIds }),
  loadPeople: (companyId: string) => post<{ devices: number }>("/people/load", { companyId }),
  peopleExportUrl: (params: { companyId: string; groupId?: string; level?: string; search?: string }) =>
    `${BASE}/people/export${buildQuery(params)}`,
  checkImport: (companyId: string, list: ImportList) =>
    post<ImportCheck>("/people/import/check", { companyId, ...list }),
  importPeople: (companyId: string, list: ImportList, key: string, deviceIds: string[]) =>
    post<{ added: number; changed: number; sent: SendResult }>("/people/import", {
      companyId,
      ...list,
      key,
      deviceIds,
    }),
  listGroups: (companyId: string) => get<{ groups: PersonGroup[] }>(`/groups${buildQuery({ companyId })}`),
  saveGroups: (companyId: string, groups: { id: string | null; name: string }[]) =>
    patch<{ groups: PersonGroup[] }>("/groups", { companyId, groups }),

  deleteDeviceRawLog: (deviceId: string, logId: string) =>
    del<{ ok: true }>(`/devices/${deviceId}/raw-logs/${logId}`),
  deleteDeviceRawLogsBulk: (deviceId: string, ids: string[]) =>
    post<{ ok: true; deleted: number }>(`/devices/${deviceId}/raw-logs/delete-bulk`, { ids }),

  deleteRawRequest: (id: string) => del<{ ok: true }>(`/raw-requests/${id}`),
  deleteRawRequestsBulk: (ids: string[]) =>
    post<{ ok: true; deleted: number }>("/raw-requests/delete-bulk", { ids }),

  getSettings: () => get<{ settings: PlatformSettings }>("/settings"),
  updateSettings: (data: SettingsUpdate) => patch<{ settings: PlatformSettings }>("/settings", data),
  // Sends a real email with unsaved SMTP values (to the signed-in super admin by default).
  testSmtp: (data: SmtpFields & { smtpHost: string; smtpPort: number; to?: string }) =>
    post<{ ok: true; to: string }>("/settings/smtp/test", data),
};
