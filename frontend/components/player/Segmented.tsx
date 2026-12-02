"use client";

/** Groupe de boutons exclusifs (niveau, mode d'entraînement, mains). */
export function Segmented<T extends string>(props: {
  value: T;
  options: readonly (readonly [T, string])[];
  onChange: (value: T) => void;
  label: string;
  title?: string;
}) {
  return (
    <div className="flex items-center gap-2" title={props.title}>
      <span className="text-zinc-400">{props.label}</span>
      <div role="group" aria-label={props.label} className="flex rounded-md bg-zinc-800 p-0.5">
        {props.options.map(([value, text]) => (
          <button
            key={value}
            type="button"
            aria-pressed={props.value === value}
            onClick={() => props.onChange(value)}
            className={`rounded px-2.5 py-1 text-xs font-medium transition-colors ${
              props.value === value
                ? "bg-zinc-100 text-zinc-900"
                : "text-zinc-300 hover:bg-zinc-700 hover:text-zinc-100"
            }`}
          >
            {text}
          </button>
        ))}
      </div>
    </div>
  );
}
