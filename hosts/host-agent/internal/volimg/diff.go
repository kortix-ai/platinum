package volimg

import "context"

// Change is one path op of Δ = B→M (contract 8.1): a write when M has the
// path and B lacks it or holds another vid, a delete when only B has it.
type Change struct {
	Path string
	Del  bool
	B    *Entry // nil when B lacks the path
	M    *Entry // nil for a delete
}

// Diff computes Δ from b to m. Pages the two indexes share (same sha at the
// same position) are skipped whole, so the cost follows the size of the
// change, not of the volume.
func Diff(ctx context.Context, b, m *Index) ([]Change, error) {
	ib := b.Seek(ctx, "")
	im := m.Seek(ctx, "")
	var out []Change
	var eb, em *Entry
	advB := func() { eb = ib.Next() }
	advM := func() { em = im.Next() }
	skip := func() bool {
		if eb != nil || em != nil {
			return false
		}
		sb, okb := ib.AtPageStart()
		sm, okm := im.AtPageStart()
		if okb && okm && sb == sm {
			ib.SkipPage()
			im.SkipPage()
			return true
		}
		return false
	}
	for {
		for skip() {
		}
		if eb == nil {
			advB()
		}
		if em == nil {
			advM()
		}
		if err := ib.Err(); err != nil {
			return nil, err
		}
		if err := im.Err(); err != nil {
			return nil, err
		}
		switch {
		case eb == nil && em == nil:
			return out, nil
		case em == nil || (eb != nil && eb.Path < em.Path):
			e := *eb
			out = append(out, Change{Path: e.Path, Del: true, B: &e})
			eb = nil
		case eb == nil || em.Path < eb.Path:
			e := *em
			out = append(out, Change{Path: e.Path, M: &e})
			em = nil
		default:
			if eb.Vid != em.Vid {
				x, y := *eb, *em
				out = append(out, Change{Path: y.Path, B: &x, M: &y})
			}
			eb, em = nil, nil
		}
	}
}
