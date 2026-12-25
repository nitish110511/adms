import { useEffect, useState } from "react";

interface Props {
  id: string;
  label: string;
  value: string;
  onChange: (date: string) => void;
}

// A date filter that applies as you type. Typing a year passes through 0002,
// 0020 and 0202 on the way: those stay in the box and are never applied.
export default function DateField({ id, label, value, onChange }: Props) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);

  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type="date"
        min="2000-01-01"
        max="2099-12-31"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          if (e.target.value >= "2000" && e.target.value < "2100") onChange(e.target.value);
        }}
        onBlur={() => setText(value)}
      />
    </div>
  );
}
