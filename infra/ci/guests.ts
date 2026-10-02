// How many CI guests (sandboxes) this controller may hold at once, across runs.
//
// MAX_CONCURRENT counts runs. With CI_GUESTS > 1 one run can hold several
// guests, so the org's cap (the Platinum CI org: 14 boxes, 192 GB) is
// enforced in guests instead: a run takes one guest to start, and asks for
// each additional guest without waiting. A run that gets fewer guests than it
// planned packs its work onto the ones it has; nothing ever waits on a token
// another run is waiting for, so the budget cannot deadlock.
//
// Default (CI_GUESTS=1): CI_MAX_GUESTS = MAX_CONCURRENT, every run holds exactly
// one guest, and admission is identical to counting runs.

export class GuestBudget {
  private used = 0;
  constructor(readonly max: number, private readonly onRelease: () => void = () => {}) {}

  get inUse(): number { return this.used; }

  /** Take one guest if the budget has room. Never waits. */
  tryAcquire(): boolean {
    if (this.used >= this.max) return false;
    this.used++;
    return true;
  }

  /** Return one guest (its sandbox is deleted or was never created). */
  release(): void {
    if (this.used > 0) this.used--;
    this.onRelease();
  }
}
