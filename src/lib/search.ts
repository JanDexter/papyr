/** Case-insensitive substring match across a record's searchable fields.
 * An empty/whitespace query matches everything, so callers can apply this
 * unconditionally without special-casing "no search active". */
export function matchesQuery(query: string, ...fields: (string | number | null | undefined)[]): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return fields.some(f => f != null && String(f).toLowerCase().includes(q));
}
