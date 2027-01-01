package metad

import "sort"

// keyIndex: the memory store's keys in order, as a list of sorted blocks of
// at most indexBlock keys. Insert, delete and seek cost O(log n + block)
// whatever the store holds. One sorted slice cost O(n) per inserted key (a
// copy of its tail, or a merge of the whole list before the next range
// read), and a volume keeps history, log and request rows for every write:
// each write made the next one slower, the store's size and not the work
// setting the price.
type keyIndex struct {
	blocks [][]string // each sorted and non-empty; every key of one below every key of the next
	n      int
}

const indexBlock = 256

func buildIndex(keys []string) keyIndex {
	sort.Strings(keys)
	var x keyIndex
	for i := 0; i < len(keys); i += indexBlock / 2 {
		j := min(i+indexBlock/2, len(keys))
		x.blocks = append(x.blocks, append([]string(nil), keys[i:j]...))
	}
	x.n = len(keys)
	return x
}

// find: the block that holds k or where it would go (the first whose last
// key is >= k; the last block past every key).
func (x *keyIndex) find(k string) int {
	i := sort.Search(len(x.blocks), func(i int) bool { b := x.blocks[i]; return b[len(b)-1] >= k })
	if i == len(x.blocks) && i > 0 {
		i--
	}
	return i
}

func (x *keyIndex) insert(k string) {
	if len(x.blocks) == 0 {
		x.blocks, x.n = [][]string{{k}}, 1
		return
	}
	bi := x.find(k)
	b := x.blocks[bi]
	j := sort.SearchStrings(b, k)
	if j < len(b) && b[j] == k {
		return
	}
	b = append(b, "")
	copy(b[j+1:], b[j:])
	b[j] = k
	x.n++
	if len(b) <= indexBlock {
		x.blocks[bi] = b
		return
	}
	h := len(b) / 2
	right := append([]string(nil), b[h:]...)
	x.blocks = append(x.blocks, nil)
	copy(x.blocks[bi+2:], x.blocks[bi+1:])
	x.blocks[bi], x.blocks[bi+1] = b[:h], right
}

func (x *keyIndex) remove(k string) {
	if len(x.blocks) == 0 {
		return
	}
	bi := x.find(k)
	b := x.blocks[bi]
	j := sort.SearchStrings(b, k)
	if j == len(b) || b[j] != k {
		return
	}
	copy(b[j:], b[j+1:])
	b[len(b)-1] = ""
	x.blocks[bi] = b[:len(b)-1]
	x.n--
	x.settle(bi)
}

// settle: an emptied block goes; a small one joins its right neighbour when
// both fit in one (deletes do not leave a long list of tiny blocks).
func (x *keyIndex) settle(bi int) {
	b := x.blocks[bi]
	if len(b) == 0 {
		x.blocks = append(x.blocks[:bi], x.blocks[bi+1:]...)
		return
	}
	if len(b) >= indexBlock/4 || bi+1 >= len(x.blocks) || len(b)+len(x.blocks[bi+1]) > indexBlock {
		return
	}
	x.blocks[bi] = append(b, x.blocks[bi+1]...)
	x.blocks = append(x.blocks[:bi+1], x.blocks[bi+2:]...)
}

// ascend calls fn on each key in [begin, end) in order until it returns false.
func (x *keyIndex) ascend(begin, end string, fn func(k string) bool) {
	if len(x.blocks) == 0 {
		return
	}
	bi := x.find(begin)
	j := sort.SearchStrings(x.blocks[bi], begin)
	for ; bi < len(x.blocks); bi, j = bi+1, 0 {
		b := x.blocks[bi]
		for ; j < len(b); j++ {
			if b[j] >= end || !fn(b[j]) {
				return
			}
		}
	}
}

// cut removes every key in [begin, end) and returns them.
func (x *keyIndex) cut(begin, end string) []string {
	var out []string
	x.ascend(begin, end, func(k string) bool { out = append(out, k); return true })
	if len(out) == 0 {
		return nil
	}
	first, last := x.find(out[0]), x.find(out[len(out)-1])
	// whole blocks inside the range go at once; the two ends are trimmed
	var keep [][]string
	for bi := first; bi <= last; bi++ {
		var rest []string
		for _, k := range x.blocks[bi] {
			if k < begin || k >= end {
				rest = append(rest, k)
			}
		}
		if len(rest) > 0 {
			keep = append(keep, rest)
		}
	}
	x.blocks = append(x.blocks[:first], append(keep, x.blocks[last+1:]...)...)
	x.n -= len(out)
	if first < len(x.blocks) {
		x.settle(first)
	}
	return out
}
