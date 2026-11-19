// A button label that swaps while its action runs ("Create" -> "Creating…")
// without changing the button's width. The other label is drawn invisibly in
// the same grid cell (a ::after from data-alt), so the button is always as wide
// as the longer one: a swap that resized the button shoved its neighbours
// (Cancel) sideways on every press. Only the shown label is in the DOM text and
// the accessible name. Styles: .busy-label in globals.css.

export function BusyLabel({ busy, idle, working }: {
  busy: boolean;
  idle: string;
  working: string;
}) {
  return (
    <span className="busy-label" data-alt={busy ? idle : working}>
      <span>{busy ? working : idle}</span>
    </span>
  );
}
