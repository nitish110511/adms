import { FormEvent, useState } from "react";
import { Link } from "react-router-dom";
import { api, ApiError, AttendanceShift, ListedPerson, PeopleDevice, PersonGroup, PersonLevel } from "../api";
import { describeSkipped, LEVELS } from "../utils/people";
import type { PageCompany } from "./CompanyPage";
import DeviceChoice from "./DeviceChoice";

interface Props {
  company: PageCompany;
  // Null to add someone new.
  person: ListedPerson | null;
  nextPin: string | null;
  devices: PeopleDevice[];
  groups: PersonGroup[];
  shifts: AttendanceShift[];
  onClose: () => void;
  // With what the admin should know about it, if anything.
  onSaved: (message: string | null) => void;
}

export default function PersonDrawer({ company, person, nextPin, devices, groups, shifts, onClose, onSaved }: Props) {
  const [pin, setPin] = useState(person?.pin ?? nextPin ?? "");
  const [name, setName] = useState(person?.name ?? "");
  const [groupId, setGroupId] = useState(person?.group?.id ?? "");
  const [level, setLevel] = useState<PersonLevel>(person?.level ?? "WORKER");
  const [shiftId, setShiftId] = useState("");
  const [deviceIds, setDeviceIds] = useState<string[]>(
    person ? [] : devices.filter((d) => d.people === "READY").map((d) => d.id)
  );
  const [added, setAdded] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // The default shift needs no entry of its own.
  const otherShifts = shifts.filter((s) => s.id !== null && !s.isDefault);
  const removable = person !== null && person.lastPunch === null;

  async function run(action: () => Promise<void>, failure: string) {
    setError(null);
    setSaving(true);
    try {
      await action();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : failure);
    } finally {
      setSaving(false);
    }
  }

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const another = (e.nativeEvent as SubmitEvent).submitter?.getAttribute("name") === "another";
    run(async () => {
      const fields = { name, groupId: groupId || null, level, deviceIds };
      const { sent } = person
        ? await api.updatePerson(company.id, person.pin, fields)
        : await api.addPerson(company.id, { ...fields, pin, shiftId: shiftId || null });
      onSaved(describeSkipped(sent));
      if (!another) return onClose();
      setAdded(`${name} (PIN ${pin}) was added.`);
      setPin(String(Number(pin) + 1));
      setName("");
      document.getElementById("person-name")?.focus();
    }, "Failed to save");
  }

  function onRemove() {
    const on = devices.filter((d) => person!.devices.some((p) => p.id === d.id)).map((d) => d.label);
    const there = on.length > 0 ? ` They are also deleted from ${on.join(" and ")}, including their face.` : "";
    if (!confirm(`Remove ${person!.name ?? "this person"} (PIN ${person!.pin})?${there}`)) return;
    run(async () => {
      await api.removePerson(company.id, person!.pin);
      onSaved(null);
      onClose();
    }, "Failed to remove them");
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-drawer" onClick={(e) => e.stopPropagation()}>
        <h3>{person ? `PIN ${person.pin}` : `Add person to ${company.name}`}</h3>
        {added && !error && <div className="notice-banner">{added}</div>}
        <form onSubmit={onSubmit}>
          <div className="form-row">
            {!person && (
              <div className="field">
                <label htmlFor="person-pin">PIN on the device</label>
                <input
                  id="person-pin"
                  value={pin}
                  inputMode="numeric"
                  pattern="[1-9][0-9]{0,8}"
                  title="1 to 9 digits, not starting with 0"
                  onChange={(e) => setPin(e.target.value)}
                  required
                />
              </div>
            )}
            <div className="field">
              <label htmlFor="person-name">Name</label>
              <input
                id="person-name"
                value={name}
                maxLength={40}
                onChange={(e) => setName(e.target.value)}
                required={!person}
                autoFocus
              />
            </div>
          </div>
          <div className="form-row">
            <div className="field">
              <label htmlFor="person-group">Group</label>
              <select id="person-group" value={groupId} onChange={(e) => setGroupId(e.target.value)}>
                <option value="">No group</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor="person-level">Level</label>
              <select id="person-level" value={level} onChange={(e) => setLevel(e.target.value as PersonLevel)}>
                {LEVELS.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.label}
                  </option>
                ))}
              </select>
            </div>
            {!person && otherShifts.length > 0 && (
              <div className="field">
                <label htmlFor="person-shift">Shift</label>
                <select id="person-shift" value={shiftId} onChange={(e) => setShiftId(e.target.value)}>
                  <option value="">{shifts.find((s) => s.isDefault)?.name} (default)</option>
                  {otherShifts.map((s) => (
                    <option key={s.id} value={s.id!}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          {level === "MANAGER" && (
            <p className="muted" style={{ marginTop: 0 }}>
              To let a manager sign in and see the attendance of their groups, add them under{" "}
              <Link to="/admin-users">Admin Users</Link> too.
            </p>
          )}

          <div className="field">
            <label>{person ? "Send the name to" : "Send to"}</label>
            <DeviceChoice devices={devices} current={person?.devices} chosen={deviceIds} onChange={setDeviceIds} />
          </div>
          <p className="muted">
            {person
              ? "Only the name changes there. If they also use a password on the device, check it afterwards."
              : "The device gets the PIN and name. Then scan the face on the device: User Mgt. > All Users > the person > Edit > Face."}
          </p>

          {error && <div className="error-banner">{error}</div>}
          <div style={{ marginTop: 20, display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button className="btn btn-primary" type="submit" disabled={saving}>
              {saving ? "Saving…" : "Save"}
            </button>
            {!person && (
              <button className="btn" type="submit" name="another" disabled={saving}>
                Save and add another
              </button>
            )}
            <button className="btn" type="button" onClick={onClose}>
              {added ? "Close" : "Cancel"}
            </button>
            {removable && (
              <button className="btn btn-danger toolbar-end" type="button" disabled={saving} onClick={onRemove}>
                Remove
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
