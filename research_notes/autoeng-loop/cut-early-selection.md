# Cut-early selection — the rigorous "score system that cuts losers early"

How the swarm confidently keeps the best few candidates and eliminates the rest
as early as the statistics allow, under expensive noisy evals. This is the math
behind ascent's pruner + the `selection.race` engine (`ascent/selection.py`,
empirical-Bernstein racing + common-random-numbers, 9/9 self-tests). Three
research slices, synthesized.

## 1. Eliminate under noise with a correctness guarantee

| Technique | Mechanism | Guarantee | Cite |
| --- | --- | --- | --- |
| **Empirical-Bernstein racing** (default) | per-candidate (1−δ) interval width `√(2·V̂·ln(3/δ)/n) + 3B·ln(3/δ)/n`; cut when a candidate's optimistic bound can't beat the leader's pessimistic bound | P(cut the true best) ≤ δ; variance-adaptive → a low-variance loser cuts on ~V/Δ² not B²/Δ² samples | [AMS'09](https://eprints.sztaki.hu/5505/) · [Maurer-Pontil](https://arxiv.org/abs/0907.3740) · [EB-Stopping ICML'08](https://icml.cc/imls/conferences/2008/papers/523.pdf) |
| **Common Random Numbers** (stack on any bound) | score every candidate on the SAME seeds; compare paired differences `d=A−B`; shared luck cancels (`Var(d)=Var(A)+Var(B)−2Cov`) — often 10× narrower | same δ, far fewer samples | [Nelson-Matejcik'95](https://ideas.repec.org/a/inm/ormnsc/v41y1995i12p1935-1945.html) |
| **Hoeffding races** | range-only interval `B·√(ln(2/δ)/2n)` | retains true best w.p. ≥1−δ; conservative (pays full B) | [Maron-Moore'93](https://proceedings.neurips.cc/paper/1993/hash/02a32ad2669e6fe298e607fe7cc0e1a0-Abstract.html) |
| **Successive Rejects / UCB-E / SE / LUCB** | reject empirical-worst each phase (fixed budget) or eliminate when UB<max LB (fixed confidence) | SR error ≤ ½K(K−1)·exp(−(n−K)/(loḡK·H₂)), rate-optimal; SE/LUCB (ε,δ)-PAC at the lower bound | [Audibert-Bubeck'10](https://www.learningtheory.org/colt2010/papers/59Audibert.pdf) · [Even-Dar'06](https://jmlr.org/papers/v7/evendar06a.html) |

## 2. Allocate the budget to maximize P(correct selection)

| Technique | Mechanism (formula in words) | For us | Cite |
| --- | --- | --- | --- |
| **OCBA / OCBA-m** | pour next evals so between non-leaders the sample ratio = (variance ÷ squared-gap-to-best); more to high-variance + near-leader designs; OCBA-m targets the top-m cutoff | the allocator: spend where variance/gap² is largest | [Chen'00](https://doi.org/10.1023/A:1008349927281) · [OCBA-m'08](https://pubsonline.informs.org/doi/10.1287/ijoc.1080.0268) |
| **PCS vs EOC** | PCS = P(pick=true best) (0/1); EOC = expected shortfall (linear) | we want the best *few* → optimize **EOC** (don't burn budget resolving ties that don't matter) | [Chick-Inoue'01](https://ideas.repec.org/a/inm/oropre/v49y2001i5p732-743.html) |
| **KN / KN++ fully-sequential IZ** | one obs per survivor per round; eliminate past a shrinking triangular boundary; KN++ re-estimates variance | the cut rule *with a proof*: P(pick within δ of best) ≥ 1−α under unequal variances | [Kim-Nelson'01](https://transportation.tech.northwestern.edu/docs/research/core-topics/logistics-and-supply-chain-management/Nelson_FullySequentialSelection.pdf) |

## 3. How aggressive can the cut be?

- **Rank-correlation is the binding constraint**, and it fails exactly among the top contenders (learning curves cross). Gate aggressive cuts on measured **top-region** Spearman (≈0.8–0.9) at the floor budget, not a headline correlation — LCDB shows SH from the smallest budget misses the best/2nd-best ~80% of the time when curves cross. [LCDB'25](https://arxiv.org/abs/2505.15657)
- **η is the aggressiveness dial; hedge it with brackets** — run one aggressive + one conservative bracket (Hyperband/ASHA) so no single η orphans the optimum. [Hyperband](https://www.jmlr.org/papers/v18/16-558.html) · [ASHA](https://arxiv.org/abs/1810.05934)
- **Budget per cut ∝ 1/gap²** — fixed-budget BAI error ≲ exp(−n/(log K·H)), H=Σ1/Δᵢ²; easy rejects are nearly free, only near-ties need budget. [SR](https://www.learningtheory.org/colt2010/papers/59Audibert.pdf)
- **SPRT / anytime-valid** — cut A-vs-B the moment sequential evidence crosses the α-boundary; valid under continuous peeking (confidence sequences). [Wald/CS](https://arxiv.org/abs/1512.04922)

## The unified cut-early policy (what ascent does / will do)

1. **ASHA rung ladder** (cheap→expensive, async) as the scaffold.
2. Within each rung, **allocate by OCBA** (variance/gap²), aim at the **top-m** boundary, optimize **EOC**.
3. **Eliminate with an empirical-Bernstein / KN++ gate** at δ = smallest meaningful improvement — P(cut true best) ≤ δ.
4. **Common random numbers** (shared seeds) + paired differences to shrink variance.
5. **Hedge η** (aggressive + conservative bracket); **n₀≈5–10 pilot evals** before trusting any variance/gap → no cut on early noise.
6. This whole thing **is** the "decision tree of cuts" + "manage swarms" + "cut early" — a rigorous funnel, not raw top-k.

**Biggest risk (all three agents agree):** discarding the true best from **early noise or non-stationarity** — guarantees assume stationary, honestly-δ-split, min-sample-floored, CRN'd evals. Mitigate with the pilot floor, the conservative bracket, gap-aware (not fixed-fraction) cuts, and the over-time δ-schedule (δₜ=6δ/π²t²) so peeking stays valid.

Implemented: `ascent/selection.py` `race()` — EB racing + CRN + over-time δ. Next: OCBA allocation + KN++ boundary + ASHA-bracket hedge.
