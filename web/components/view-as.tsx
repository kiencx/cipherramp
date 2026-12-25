'use client';
import { useId } from 'react';
import { type Viewer, VIEWERS } from '../lib/visibility';

export function ViewAs({ value, onChange }: { value: Viewer; onChange: (v: Viewer) => void }) {
  const name = useId();
  return (
    <fieldset className="view-as">
      <legend>View as</legend>
      {VIEWERS.map((v) => (
        <label key={v.id}>
          <input type="radio" name={name} value={v.id} checked={value === v.id} onChange={() => onChange(v.id)} />
          <span>{v.label}</span>
        </label>
      ))}
    </fieldset>
  );
}
