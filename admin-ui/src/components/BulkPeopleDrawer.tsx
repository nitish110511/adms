import { FormEvent, useState } from "react";
import { api, ApiError, AttendanceShift, PeopleDevice, PersonGroup } from "../api";
import { describeSkipped } from "../utils/people";
import DeviceChoice from "./DeviceChoice";
import ShiftChangeFields, { newShiftChange, toApi } from "./ShiftChangeFields";

export type BulkAction = "group" | "shift" | "send";

interface Props {
  action: BulkAction;
  companyId: string;
  pins: string[];
  groups: PersonGroup[];
  shifts: AttendanceShift[];
  devices: PeopleDevice[];
  onClose: () => void;
  onSaved: (message: string | null) => void;
}

const TITLES: Record<BulkAction, string> = { group: "Set group", shift: "Change shift", send: "Send to device" };

// One change for everyone selected on the People page.
export default function BulkPeopleDrawer({
  action,
  companyId,
  pins,
  groups,
  shifts,
  devices,
  onClose,
  onSaved,
}: Props) {
  const [groupId, setGroupId] = useState("");
  const [change, setChange] = useState(newShiftChange);
  const [deviceIds, setDeviceIds] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function save(): Promise<string | null> {
    if (action === "group") await api.setPeopleGroup(companyId, pins, groupId || null);
    else if (action === "shift") await api.setPeopleShift(companyId, pins, toApi(change));
    else return describeSkipped((await api.sendPeople(companyId, pins, deviceIds)).sent);
    return null;
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      onSaved(await save());
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to save");
      setSaving(false);
    }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-drawer" onClick={(e) => e.stopPropagation()}>
        <h3>
          {TITLES[action]}: {pins.length} {pins.length === 1 ? "person" : "people"}
        </h3>
        <form onSubmit={onSubmit}>
          {action === "group" && (
            <div className="field">
              <label htmlFor="bulk-group">Group</label>
              <select id="bulk-group" value={groupId} onChange={(e) => setGroupId(e.target.value)}>
                <option value="">No group</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
              {groups.length === 0 && (
                <p className="muted">There are no groups yet. Add them with the Groups button first.</p>
              )}
            </div>
          )}
          {action === "shift" && <ShiftChangeFields shifts={shifts} value={change} onChange={setChange} />}
          {action === "send" && (
            <div className="field">
              <label>Devices</label>
              <DeviceChoice devices={devices} chosen={deviceIds} onChange={setDeviceIds} />
              <p className="muted">
                New people are added with their PIN and name. People who are already there only get the name.
              </p>
            </div>
          )}
          {error && <div className="error-banner">{error}</div>}
          <div style={{ marginTop: 20, display: "flex", gap: 8 }}>
            <button
              className="btn btn-primary"
              type="submit"
              disabled={saving || (action === "send" && deviceIds.length === 0)}
            >
              {saving ? "Saving…" : action === "send" ? "Send" : "Save"}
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
