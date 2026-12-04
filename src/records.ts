/**
 * Records keyed by names that come from plugins, files or users (file names, skill, command, hook and
 * config names, plugin ids, variable names). An ordinary object resolves names such as `constructor` or
 * `toString` through its prototype and treats an assignment to `__proto__` as a prototype change, so such
 * a record has no prototype, and lookups read only the record's own properties.
 */

/** An empty record without a prototype: every name, `__proto__` included, is an ordinary key. */
export function emptyRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

/** A copy of `record` without a prototype. */
export function toRecord<T>(record: Record<string, T>): Record<string, T> {
  const out = emptyRecord<T>();
  for (const [key, value] of Object.entries(record)) out[key] = value;
  return out;
}

/** The value `record` holds under `key` itself, never one inherited from a prototype. */
export function own<T>(record: Record<string, T> | undefined, key: string): T | undefined {
  return record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined;
}
