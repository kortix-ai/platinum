// How many of one thing a leader's loop has under way at once. It begins every few seconds, and leaves out what has not
// ended since the last time.
//
// Each has a place, and leaves it at its end. But a connection to the database can go silent without being closed, and
// the client gives up on only some of what waits for one (db/readOnlyRetry.ts): the rest hears nothing for minutes, or
// never. So a place is lost after SILENT_MS without a sign of life, as soon as somebody else wants it. Who has lost it
// can still get an answer, and must do nothing more then: it is told what is no longer so, and is one too many.

/** The database gives up on a statement much sooner (db/client.ts), and a look at a pull request loses its lease then too (previewPass.ts). */
export const SILENT_MS = 120_000;

export type Place = {
  /** Whether it is still one's own: to be asked after a wait, before anything is done. That is a sign of life. */
  keep(): boolean;
  leave(): void;
};

export class Places {
  /** Until when those that are taken are held without another sign of life. */
  private readonly until = new Map<Place, number>();

  /** Those of `most` that are free now. */
  take(most = 1): Place[] {
    for (const [place, until] of this.until) if (until <= Date.now()) this.until.delete(place);
    return Array.from({ length: most - this.until.size }, () => this.give());
  }

  private give(): Place {
    const alive = () => this.until.set(place, Date.now() + SILENT_MS);
    const place: Place = { keep: () => this.until.has(place) && !!alive(), leave: () => { this.until.delete(place); } };
    alive();
    return place;
  }
}
