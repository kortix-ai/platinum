package volfmt

// Kind is an object namespace under a store root ("recipes", "packs").
type Kind string

// Validate checks that a chunk ref's sizes are in range (what a reader
// checks before it trusts a ref from a recipe or a catalog).
func (c ChunkRef) Validate() error { return c.validate() }

// ReadRange is one ranged GET of a pack: bytes [Off, End) of Pack hold the
// frames of Refs (indexes into the refs given to PlanReads).
type ReadRange struct {
	Pack     SHA
	Off, End uint64
	Refs     []int
}

// PlanReads groups chunk refs into ranged reads, adjacent frames of one pack
// in one request (the block reader's coalescing rule).
func PlanReads(refs []ChunkRef) []ReadRange {
	prs := planReads(refs)
	out := make([]ReadRange, len(prs))
	for i, p := range prs {
		out[i] = ReadRange{Pack: p.pack, Off: p.off, End: p.end, Refs: p.refs}
	}
	return out
}
