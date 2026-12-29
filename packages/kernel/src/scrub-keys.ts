// src/scrub-keys.ts — the names of an object's fields, when a credential stands in a name: a map keyed by
// connection string, a counter per API key. Every redactor of this package walks objects through here.
import { scrubForEgress } from "./secret-scrub.ts";

/**
 * Each field name of `value` with the name to show for it: credentials inside a name are scrubbed like any
 * other text. Two names that then look the same get a number, so no field is lost. The numbers go by the
 * order of the real names, not of the fields, so equal objects get equal names.
 */
export function shownKeys(value: object): ReadonlyMap<string, string> {
  const shown = new Map(
    Object.keys(value).map((key) => [key, scrubForEgress(key)]),
  );
  const changed = [...shown].filter(([key, name]) => key !== name);
  if (changed.length === 0) return shown;
  const taken = new Set([...shown.keys()]);
  const next = new Map<string, number>();
  for (const [key, name] of changed.sort(([a], [b]) => (a < b ? -1 : 1))) {
    let n = next.get(name) ?? 1;
    const numbered = () => (n === 1 ? name : `${name} (${n})`);
    while (taken.has(numbered())) n += 1;
    taken.add(numbered());
    shown.set(key, numbered());
    next.set(name, n + 1);
  }
  return shown;
}

/** A copy of `value` with scrubbed names. `redact` gets the real name of a field, and decides by it. */
export function mapFields(
  value: object,
  redact: (key: string, field: unknown) => unknown,
): Record<string, unknown> {
  const shown = shownKeys(value);
  return Object.fromEntries(
    Object.entries(value).map(([key, field]: [string, unknown]) => [
      shown.get(key) ?? key,
      redact(key, field),
    ]),
  );
}
