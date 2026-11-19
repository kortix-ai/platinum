"""Dependency-free self-tests. Run: `python -m ascent.cli selftest`
(functions are named test_* so pytest discovers them too)."""
from __future__ import annotations

import os
import random
import tempfile

from .decision import ebh, evalue_mean_positive
from .experiment import run_switchback
from .feasibility import deb_key
from .model import FeatureEncoder, GPModel, expected_improvement
from .optimizer import LAHC, TPE, RandomSearch
from .runner import run as run_study
from .space import Categorical, Float, SearchSpace
from .study import Study
from .types import Result


def test_space_bounds_and_conditional():
    rng = random.Random(0)
    sp = SearchSpace({"a": Float(0, 1), "m": Categorical(["x", "y"]), "b": Float(0, 1)},
                     conditions={"b": lambda c: c.get("m") == "y"})
    for _ in range(200):
        c = sp.sample(rng)
        assert 0.0 <= c["a"] <= 1.0
        assert ("b" in c) == (c["m"] == "y")   # conditional present iff active
        assert sp.validate(c)
        n = sp.perturb(c, rng, 0.2)
        assert 0.0 <= n["a"] <= 1.0


def test_feasibility_first():
    infeasible = Result(objectives={"f": -100.0}, feasible=False, violations={"g": 5.0})
    feasible = Result(objectives={"f": 100.0}, feasible=True)
    assert deb_key(feasible, {"f": 1}) < deb_key(infeasible, {"f": 1})  # feasible wins despite worse f


def test_pareto_sweep_matches_pairwise():
    from .feasibility import dominates, pareto_front
    from .types import Result
    rng = random.Random(11)
    objs = ["a", "b", "c"]
    for trial in range(30):
        rs = []
        for i in range(rng.randint(1, 60)):
            feas = rng.random() < 0.7
            r = Result(objectives={o: float(rng.randint(0, 6)) for o in objs}, feasible=feas,
                       violations={} if feas else {"_": float(rng.randint(1, 3))})
            rs.append((i, r))
        naive = {t for t, r in rs if not any(dominates(o, r, objs) for _, o in rs if o is not r)}
        assert {t for t, _ in pareto_front(rs, objs)} == naive, f"front mismatch on case {trial}"


def test_study_roundtrip_and_resume():
    path = os.path.join(tempfile.mkdtemp(), "s.db")
    st = Study(path, ["f"], {"f": 1.0})
    st.record_ask("t1", {"x": 1.0})
    st.record_result("t1", Result(objectives={"f": 3.0}, feasible=True))
    st.record_ask("t2", {"x": 2.0})
    st.record_result("t2", Result(objectives={"f": 1.0}, feasible=True))
    assert st.best()[0] == "t2"               # lower f wins
    st2 = Study(path, ["f"], {"f": 1.0})      # reopen -> resume
    assert st2.count("done") == 2


def test_tpe_beats_random():
    # minimize sum of squares in 4D; TPE should end lower than random at equal budget.
    sp = SearchSpace({f"x{i}": Float(-5, 5) for i in range(4)})
    weights = {"f": 1.0}

    class E:
        objectives = ["f"]
        def evaluate(self, c, report=None):
            return Result(objectives={"f": sum(v * v for v in c.values())}, feasible=True)

    def best_with(opt, path):
        st = Study(path, ["f"], weights)
        run_study(sp, E(), st, opt, n_trials=120, workers=1)
        return st.best()[2].objectives["f"]

    d = tempfile.mkdtemp()
    r = best_with(RandomSearch(sp, weights, seed=1), os.path.join(d, "r.db"))
    t = best_with(TPE(sp, weights, seed=1, n_startup=20), os.path.join(d, "t.db"))
    assert t <= r + 1e-9, f"TPE ({t:.3f}) should beat random ({r:.3f})"


def test_gp_predicts_and_narrows():
    sp = SearchSpace({"x": Float(0, 1)})
    enc = FeatureEncoder(sp)
    cfgs = [{"x": v / 10.0} for v in range(11)]
    y = [(c["x"] - 0.2) ** 2 for c in cfgs]   # min near 0.2
    gp = GPModel(enc).fit(cfgs, y)
    near_min = gp.predict({"x": 0.2}).mean
    near_max = gp.predict({"x": 1.0}).mean
    assert near_min < near_max                 # models the shape
    on_data = gp.predict({"x": 0.5}).std
    off_data = gp.predict({"x": 2.0}).std       # far outside -> more uncertain
    assert off_data >= on_data


def test_ei_and_ebh():
    from .model import Prediction
    assert expected_improvement(1.0, Prediction(0.5, 0.3)) > 0   # improvement region
    # strong e-values get rejected; null-ish (1.0) do not
    rejected = ebh([200.0, 150.0, 1.0, 1.0, 1.0], alpha=0.1)
    assert 0 in rejected and 2 not in rejected


def test_evalue_grows_under_effect():
    rng = random.Random(0)
    pos = [0.5 + rng.gauss(0, 1) for _ in range(300)]   # true mean > 0
    null = [rng.gauss(0, 1) for _ in range(300)]
    assert evalue_mean_positive(pos, 1.0, 0.3) > evalue_mean_positive(null, 1.0, 0.3)


def test_race_picks_best_and_cuts():
    from .selection import race
    cands = [{"id": i, "mu": m} for i, m in enumerate([0.0, 0.02, 0.4, 0.9])]

    def ev(c, seed):
        import random as _r
        return c["mu"] + _r.Random(seed * 997 + c["id"]).gauss(0, 0.05)

    winner, info = race(cands, ev, rounds=120, delta=0.2, B=1.0, min_samples=5)
    assert winner["id"] in (0, 1)                 # keeps a true contender
    assert len(info["cut_log"]) >= 1              # cut at least the clear loser


def test_switchback_accepts_effect_not_null():
    ab_eff, est_eff = run_switchback(true_effect=0.4, use_burnin=True, seed=1)
    ab_null, est_null = run_switchback(true_effect=0.0, use_burnin=True, seed=2)
    assert est_eff > est_null
    assert ab_eff.evalue() > ab_null.evalue()


def run() -> int:
    tests = [v for k, v in sorted(globals().items()) if k.startswith("test_") and callable(v)]
    failed = 0
    for t in tests:
        try:
            t()
            print(f"  PASS  {t.__name__}")
        except Exception as e:  # noqa: BLE001
            failed += 1
            print(f"  FAIL  {t.__name__}: {e}")
    print(f"{len(tests) - failed}/{len(tests)} passed")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(run())
