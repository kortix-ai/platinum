/** One stored name from the two a form asks for: "Ada Lovelace", "Ada" or "". */
export function fullName(first: string, last: string): string {
  return [first.trim(), last.trim()].filter(Boolean).join(' ');
}
