import { FormEvent, useEffect, useState } from "react";
import { api, AdminRole, AdminUserSummary, ApiError, CompanyOption, PersonGroup } from "../api";
import { useAuth } from "../context/AuthContext";
import DataTable, { Column } from "../components/DataTable";
import { useDataTable } from "../hooks/useDataTable";
import { KeyRound, Trash2, Users } from "lucide-react";
import IconButton from "../components/IconButton";
import GroupChoice from "../components/GroupChoice";
import ManagerGroupsDrawer from "../components/ManagerGroupsDrawer";
import { formatDateTime } from "../utils/dateFormat";
import { ROLE_LABELS } from "../utils/people";

export default function AdminUsers() {
  const { user } = useAuth();
  const [companies, setCompanies] = useState<CompanyOption[]>([]);
  const [roleFilter, setRoleFilter] = useState("");
  const [companyFilter, setCompanyFilter] = useState("");
  const [actionError, setError] = useState<string | null>(null);

  const table = useDataTable<AdminUserSummary>({
    fetcher: async (q) => {
      const r = await api.listAdminUsers({
        ...q,
        role: roleFilter || undefined,
        companyId: companyFilter || undefined,
      });
      return { rows: r.adminUsers, total: r.total };
    },
    defaultSort: { sortBy: "createdAt", sortDir: "desc" },
    deps: [roleFilter, companyFilter],
    errorMessage: "Failed to load admin users",
  });
  const error = actionError ?? table.error;

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [role, setRole] = useState<AdminRole>("COMPANY_ADMIN");
  const [companyId, setCompanyId] = useState("");
  // For a manager: the company's groups, and those they will see.
  const [groups, setGroups] = useState<PersonGroup[] | null>(null);
  const [groupIds, setGroupIds] = useState<string[]>([]);
  const [groupsTarget, setGroupsTarget] = useState<AdminUserSummary | null>(null);
  const [creating, setCreating] = useState(false);

  const [resetTarget, setResetTarget] = useState<string | null>(null);
  const [resetPassword, setResetPassword] = useState("");
  const [resetConfirm, setResetConfirm] = useState("");

  useEffect(() => {
    api.listCompanyOptions().then((c) => {
      setCompanies(c.companies);
      setCompanyId((current) => current || c.companies[0]?.id || "");
    });
  }, []);

  useEffect(() => {
    setGroups(null);
    setGroupIds([]);
    if (role !== "MANAGER" || !companyId) return;
    let stale = false;
    api.listGroups(companyId).then(
      (r) => !stale && setGroups(r.groups),
      () => !stale && setError("Failed to load the groups")
    );
    return () => {
      stale = true;
    };
  }, [role, companyId]);

  const load = table.reload;

  async function onCreate(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (password !== confirmPassword) {
      setError("Password and confirmation do not match");
      return;
    }
    if (role === "MANAGER" && groupIds.length === 0) {
      setError("Choose at least one group for the manager");
      return;
    }
    setCreating(true);
    try {
      await api.createAdminUser({
        email,
        password,
        role,
        companyId: role === "SUPER_ADMIN" ? null : companyId,
        groupIds: role === "MANAGER" ? groupIds : undefined,
      });
      setEmail("");
      setPassword("");
      setConfirmPassword("");
      setGroupIds([]);
      table.setPage(1);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to create admin user");
    } finally {
      setCreating(false);
    }
  }

  async function onDelete(id: string) {
    if (!confirm("Delete this admin user?")) return;
    try {
      await api.deleteAdminUser(id);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to delete admin user");
    }
  }

  async function onResetPassword(e: FormEvent) {
    e.preventDefault();
    if (!resetTarget) return;
    if (resetPassword !== resetConfirm) {
      setError("Password and confirmation do not match");
      return;
    }
    try {
      await api.resetAdminUserPassword(resetTarget, resetPassword);
      setResetTarget(null);
      setResetPassword("");
      setResetConfirm("");
      alert("Password reset. The user will be prompted to change it on next login.");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to reset password");
    }
  }

  // A company admin runs their managers, but no other admin.
  const canChange = (u: AdminUserSummary) => user?.role === "SUPER_ADMIN" || u.role === "MANAGER";

  const columns: Column<AdminUserSummary>[] = [
    { key: "email", header: "Email", sortable: true, render: (u) => u.email },
    {
      // Not sortable: computed from a nullable timestamp, no index.
      key: "verified",
      header: "Email status",
      render: (u) =>
        u.emailVerified !== false ? (
          <span
            className="badge badge-verified"
            title={u.emailVerifiedAt ? `Verified ${formatDateTime(u.emailVerifiedAt)}` : "Verified"}
          >
            Verified
          </span>
        ) : (
          <span
            className="badge badge-unverified"
            title="Hasn't clicked the signup verification link yet. Can't sign in until then; removed after 48 hours if never verified."
          >
            Unverified
          </span>
        ),
    },
    {
      key: "role",
      header: "Role",
      sortable: true,
      render: (u) => (
        <>
          {ROLE_LABELS[u.role]}
          {u.role === "MANAGER" && (
            <span className="cell-note">{u.groups?.map((g) => g.name).join(", ") || "no groups"}</span>
          )}
        </>
      ),
    },
    {
      key: "company",
      header: "Company",
      sortable: true,
      render: (u) => companies.find((c) => c.id === u.companyId)?.name ?? "—",
    },
    {
      key: "actions",
      header: "",
      cellClassName: "actions-cell",
      render: (u) => (
        <>
          {u.role === "MANAGER" && (
            <IconButton icon={Users} label="Change groups" onClick={() => setGroupsTarget(u)} />
          )}
          {canChange(u) && (
            <IconButton icon={KeyRound} label="Reset password" onClick={() => setResetTarget(u.id)} />
          )}
          {canChange(u) && u.id !== user?.id && (
            <IconButton icon={Trash2} label="Delete" variant="danger" onClick={() => onDelete(u.id)} />
          )}
        </>
      ),
    },
  ];

  return (
    <div>
      <h2>Admin Users</h2>
      {error && <div className="error-banner">{error}</div>}

      <div className="card">
        <h3>New admin user</h3>
        <form onSubmit={onCreate}>
          <div className="form-row">
            <div className="field">
              <label>Email</label>
              <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
            </div>
            <div className="field">
              <label>Temporary password</label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                minLength={8}
                autoComplete="new-password"
                required
              />
            </div>
            <div className="field">
              <label>Confirm password</label>
              <input
                type="password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                minLength={8}
                autoComplete="new-password"
                required
              />
            </div>
          </div>
          <div className="form-row">
            <div className="field">
              <label>Role</label>
              <select value={role} onChange={(e) => setRole(e.target.value as AdminRole)}>
                <option value="COMPANY_ADMIN">Company admin</option>
                <option value="MANAGER">Manager (sees attendance of their groups)</option>
                {user?.role === "SUPER_ADMIN" && <option value="SUPER_ADMIN">Super admin</option>}
              </select>
            </div>
            {role !== "SUPER_ADMIN" && (
              <div className="field">
                <label>Company</label>
                <select value={companyId} onChange={(e) => setCompanyId(e.target.value)} required>
                  {companies.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
          {role === "MANAGER" && groups && (
            <div className="field">
              <label>Groups they see</label>
              <GroupChoice companyId={companyId} groups={groups} chosen={groupIds} onChange={setGroupIds} />
            </div>
          )}
          <button className="btn btn-primary" type="submit" disabled={creating}>
            {creating ? "Creating…" : "Create admin user"}
          </button>
        </form>
      </div>

      <div className="card">
        <DataTable
          columns={columns}
          rows={table.rows}
          rowKey={(u) => u.id}
          loading={table.loading}
          sort={table.sort}
          onSort={table.toggleSort}
          page={table.page}
          pageSize={table.pageSize}
          total={table.total}
          onPageChange={table.setPage}
          onPageSizeChange={table.setPageSize}
          emptyMessage="No admin users found."
          searchValue={table.searchInput}
          onSearchChange={table.setSearchInput}
          searchPlaceholder="Search email or company…"
          toolbar={
            <>
              {user?.role === "SUPER_ADMIN" && (
                <select
                  className="datatable-filter"
                  aria-label="Filter by role"
                  value={roleFilter}
                  onChange={(e) => setRoleFilter(e.target.value)}
                >
                  <option value="">All roles</option>
                  <option value="SUPER_ADMIN">Super admin</option>
                  <option value="COMPANY_ADMIN">Company admin</option>
                  <option value="MANAGER">Manager</option>
                </select>
              )}
              {user?.role === "SUPER_ADMIN" && (
                <select
                  className="datatable-filter"
                  aria-label="Filter by company"
                  value={companyFilter}
                  onChange={(e) => setCompanyFilter(e.target.value)}
                >
                  <option value="">All companies</option>
                  {companies.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              )}
            </>
          }
        />
      </div>

      {groupsTarget && (
        <ManagerGroupsDrawer manager={groupsTarget} onClose={() => setGroupsTarget(null)} onSaved={load} />
      )}

      {resetTarget && (
        <div className="modal-overlay" onClick={() => setResetTarget(null)}>
          <div className="modal-drawer" style={{ width: 360 }} onClick={(e) => e.stopPropagation()}>
            <h3>Reset password</h3>
            <form onSubmit={onResetPassword}>
              <div className="field">
                <label>New temporary password</label>
                <input
                  type="password"
                  value={resetPassword}
                  onChange={(e) => setResetPassword(e.target.value)}
                  minLength={8}
                  required
                  autoFocus
                />
              </div>
              <div className="field">
                <label>Confirm password</label>
                <input
                  type="password"
                  value={resetConfirm}
                  onChange={(e) => setResetConfirm(e.target.value)}
                  minLength={8}
                  required
                />
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                <button className="btn btn-primary" type="submit">
                  Reset
                </button>
                <button className="btn" type="button" onClick={() => setResetTarget(null)}>
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
