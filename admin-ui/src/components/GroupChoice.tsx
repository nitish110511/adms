import { Link } from "react-router-dom";

interface Props {
  groups: { id: string; name: string }[];
  chosen: string[];
  onChange: (ids: string[]) => void;
}

// Checkboxes for the groups a manager sees.
export default function GroupChoice({ groups, chosen, onChange }: Props) {
  if (groups.length === 0) {
    return (
      <p className="muted">
        This company has no groups yet. Add them on the <Link to="/people">People</Link> page first.
      </p>
    );
  }
  return (
    <div className="weekday-row">
      {groups.map((g) => (
        <label className="check-row" key={g.id}>
          <input
            type="checkbox"
            checked={chosen.includes(g.id)}
            onChange={(e) => onChange(e.target.checked ? [...chosen, g.id] : chosen.filter((id) => id !== g.id))}
          />
          {g.name}
        </label>
      ))}
    </div>
  );
}
