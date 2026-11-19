/** One stored name from the two a form asks for: "Ada Lovelace", "Ada" or "". */
export function fullName(first: string, last: string): string {
  return [first, last].map((part) => part.trim()).filter(Boolean).join(' ');
}
