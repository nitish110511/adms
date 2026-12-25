import type { PeopleDevice, PersonDevice } from "../api";
import { deviceState } from "../utils/people";

interface Props {
  devices: PeopleDevice[];
  // Where one person already is. Left out when choosing for several.
  current?: PersonDevice[];
  chosen: string[];
  onChange: (ids: string[]) => void;
}

export const canReceive = (device: PeopleDevice) => device.people === "READY" || device.people === "UNLISTED";

function note(device: PeopleDevice, current?: PersonDevice[]): string | null {
  if (device.people === "UNREAD") return "read its people first";
  if (device.people === "LOADING") return "reading its people…";
  const on = current?.find((d) => d.id === device.id);
  if (on) return deviceState(on).note ?? "already there";
  return device.people === "UNLISTED" ? "didn't list its people, so check that the PIN is free there" : null;
}

// Checkboxes for the devices to send someone to.
export default function DeviceChoice({ devices, current, chosen, onChange }: Props) {
  if (devices.length === 0) return <p className="muted">This company has no devices yet.</p>;
  return (
    <>
      {devices.map((d) => {
        const text = note(d, current);
        return (
          <label className="check-row" key={d.id}>
            <input
              type="checkbox"
              checked={chosen.includes(d.id)}
              disabled={!canReceive(d)}
              onChange={(e) => onChange(e.target.checked ? [...chosen, d.id] : chosen.filter((id) => id !== d.id))}
            />
            <span>
              {d.label} {text && <span className="muted">({text})</span>}
            </span>
          </label>
        );
      })}
    </>
  );
}
