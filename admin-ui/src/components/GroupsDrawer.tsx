import { FormEvent, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { api, ApiError, PersonGroup } from "../api";
import type { PageCompany } from "./CompanyPage";
import IconButton from "./IconButton";

interface Props {
  company: PageCompany;
  groups: PersonGroup[];
  onClose: () => void;
  onSaved: (groups: PersonGroup[]) => void;
}

// The key only tells unsaved groups apart on screen.
type Row = { key: number; id: string | null; name: string; people: number };
let nextKey = 1;

export default function GroupsDrawer({ company, groups, onClose, onSaved }: Props) {
  const [rows, setRows] = useState<Row[]>(() =>
    groups.length > 0
      ? groups.map((g) => ({ ...g, key: nextKey++ }))
      : [{ key: nextKey++, id: null, name: "", people: 0 }]
  );
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  function remove(row: Row) {
    if (row.people > 0 && !confirm(`Remove "${row.name}"? Its ${row.people} people stay, without a group.`)) return;
    setRows((all) => all.filter((r) => r.key !== row.key));
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      const { groups: saved } = await api.saveGroups(
        company.id,
        rows.map(({ id, name }) => ({ id, name }))
      );
      onSaved(saved);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to save");
      setSaving(false);
    }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-drawer" onClick={(e) => e.stopPropagation()}>
        <h3>Groups of {company.name}</h3>
        <p className="muted">Teams, crews or departments. Each person can be in one.</p>
        <form onSubmit={onSubmit}>
          {rows.map((row) => (
            <div className="line-item" key={row.key}>
              <input
                aria-label="Group name"
                value={row.name}
                maxLength={50}
                placeholder="e.g. Furnace"
                autoFocus={row.id === null}
                onChange={(e) =>
                  setRows((all) => all.map((r) => (r.key === row.key ? { ...r, name: e.target.value } : r)))
                }
                required
              />
              <span className="muted line-item-note">{row.people > 0 ? `${row.people} people` : ""}</span>
              <IconButton icon={Trash2} label="Remove group" variant="danger" onClick={() => remove(row)} />
            </div>
          ))}
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setRows((all) => [...all, { key: nextKey++, id: null, name: "", people: 0 }])}
          >
            <Plus size={14} aria-hidden /> Add group
          </button>

          {error && (
            <div className="error-banner" style={{ marginTop: 16 }}>
              {error}
            </div>
          )}
          <div style={{ marginTop: 20, display: "flex", gap: 8 }}>
            <button className="btn btn-primary" type="submit" disabled={saving}>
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
