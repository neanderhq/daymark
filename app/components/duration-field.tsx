"use client";

import { useState } from "react";
import { Choice, Field } from "./ui";
import { Input as NumberInput } from "../../components/ui/input";

const usual = ["15", "30", "45", "60", "90"];

/** The usual lengths, or any number of minutes. The value is the text of the minutes. */
export function DurationField({ id, value, onChange }: { id: string; value: string; onChange: (value: string) => void }) {
  const [own, setOwn] = useState(!usual.includes(value));
  return <Field id={id} label="Length">
    <div data-pair="">
      <Choice id={id} value={own ? "own" : value} onChange={next => { setOwn(next === "own"); if (next !== "own") onChange(next); }} className="w-44"
        options={[...usual.map(minutes => ({ value: minutes, label: `${minutes} minutes` })), { value: "own", label: "Another length" }]} />
      {own && <label><span className="sr-only">Minutes</span><NumberInput type="number" min={5} max={480} step={1} required value={value} onChange={event => onChange(event.target.value)} className="w-24" /> minutes</label>}
    </div>
  </Field>;
}
