import { FormEvent, useEffect, useState } from "react";
import { AdminUserSummary, api, ApiError, PersonGroup } from "../api";
import GroupChoice from "./GroupChoice";

interface Props {
  manager: AdminUserSummary;
  onClose: () => void;
  onSaved: () => void;
}

export default function ManagerGroupsDrawer({ manager, onClose, onSaved }: Props) {
  const [groups, setGroups] = useState<PersonGroup[] | null>(null);
  const [chosen, setChosen] = useState(() => manager.groups?.map((g) => g.id) ?? []);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api
      .listGroups(manager.companyId!)
      .then((r) => setGroups(r.groups))
      .catch(() => setError("Failed to load the groups"));
  }, [manager.companyId]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      await api.updateAdminUser(manager.id, { groupIds: chosen });
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to save");
      setSaving(false);
    }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-drawer" style={{ width: 360 }} onClick={(e) => e.stopPropagation()}>
        <h3>Groups</h3>
        <p className="muted">{manager.email} sees the attendance of these groups. A change applies at once.</p>
        <form onSubmit={onSubmit}>
          {groups && (
            <GroupChoice companyId={manager.companyId!} groups={groups} chosen={chosen} onChange={setChosen} />
          )}
          {error && (
            <div className="error-banner" style={{ marginTop: 16 }}>
              {error}
            </div>
          )}
          <div style={{ marginTop: 20, display: "flex", gap: 8 }}>
            <button className="btn btn-primary" type="submit" disabled={saving || chosen.length === 0}>
              {saving ? "Saving…" : "Save"}
            </button>
            <button className="btn" type="button" onClick={onClose}>
              Cancel
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
