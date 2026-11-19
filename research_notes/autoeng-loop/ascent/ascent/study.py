"""Durable study store (SQLite): the single source of truth for trials.

Workers are stateless and fungible — all state lives here, so the loop resumes
after any crash and every trial is auditable. Swap SQLite for Postgres to share
one study across a worker fleet (the Vizier always-on-study pattern).
"""
from __future__ import annotations

import json
import sqlite3
import threading
import time
import uuid

from .feasibility import deb_key, pareto_front, scalarize
from .types import Result

_SCHEMA = """
CREATE TABLE IF NOT EXISTS trials (
    trial_id   TEXT PRIMARY KEY,
    state      TEXT NOT NULL,          -- running | done | pruned
    config     TEXT NOT NULL,
    producer   TEXT,
    objectives TEXT,
    feasible   INTEGER,
    violation  REAL,
    scalar     REAL,
    cost       REAL,
    meta       TEXT,
    asked_at   REAL,
    told_at    REAL
);
"""


class Study:
    def __init__(self, path: str, objectives: list[str], weights: dict | None = None):
        self.path = path
        self.objectives = objectives
        self.weights = weights or {o: 1.0 for o in objectives}
        self._lock = threading.Lock()
        self._db = sqlite3.connect(path, check_same_thread=False)
        self._db.execute(_SCHEMA)
        self._db.commit()

    # --- trial lifecycle -------------------------------------------------
    def new_trial_id(self) -> str:
        return uuid.uuid4().hex

    def record_ask(self, trial_id: str, config: dict, producer: str = "") -> None:
        with self._lock:
            self._db.execute(
                "INSERT OR REPLACE INTO trials(trial_id,state,config,producer,asked_at) "
                "VALUES(?,?,?,?,?)",
                (trial_id, "running", json.dumps(config), producer, time.time()),
            )
            self._db.commit()

    def record_result(self, trial_id: str, result: Result) -> None:
        with self._lock:
            self._db.execute(
                "UPDATE trials SET state='done', objectives=?, feasible=?, violation=?, "
                "scalar=?, cost=?, meta=?, told_at=? WHERE trial_id=?",
                (
                    json.dumps(result.objectives),
                    1 if result.truly_feasible else 0,
                    result.total_violation(),
                    scalarize(result, self.weights),
                    result.cost,
                    json.dumps(result.meta),
                    time.time(),
                    trial_id,
                ),
            )
            self._db.commit()

    def record_pruned(self, trial_id: str) -> None:
        with self._lock:
            self._db.execute("UPDATE trials SET state='pruned', told_at=? WHERE trial_id=?",
                             (time.time(), trial_id))
            self._db.commit()

    # --- queries ---------------------------------------------------------
    def count(self, state: str | None = None) -> int:
        q = "SELECT COUNT(*) FROM trials" + (" WHERE state=?" if state else "")
        cur = self._db.execute(q, (state,) if state else ())
        return cur.fetchone()[0]

    def _rows_done(self):
        return self._db.execute(
            "SELECT trial_id,config,objectives,feasible,violation,scalar,cost "
            "FROM trials WHERE state='done'").fetchall()

    def best(self):
        """Return (trial_id, config, Result) of the feasibility-first best, or None."""
        best = None
        best_key = None
        for tid, cfg, objs, feas, viol, scal, cost in self._rows_done():
            r = Result(objectives=json.loads(objs), feasible=bool(feas),
                       violations={} if feas else {"_": viol}, cost=cost)
            key = deb_key(r, self.weights)
            if best_key is None or key < best_key:
                best_key, best = key, (tid, json.loads(cfg), r)
        return best

    def pareto(self):
        results = []
        for tid, cfg, objs, feas, viol, scal, cost in self._rows_done():
            results.append((tid, Result(objectives=json.loads(objs), feasible=bool(feas),
                                        violations={} if feas else {"_": viol}, cost=cost)))
        objs = self.objectives or (list(results[0][1].objectives.keys()) if results else [])
        return pareto_front(results, objs)

    def top(self, k: int = 5):
        """Return up to k (config, Result) pairs, feasibility-first best first."""
        rows = []
        for tid, cfg, objs, feas, viol, scal, cost in self._rows_done():
            r = Result(objectives=json.loads(objs), feasible=bool(feas),
                       violations={} if feas else {"_": viol}, cost=cost)
            rows.append((json.loads(cfg), r))
        rows.sort(key=lambda cr: deb_key(cr[1], self.weights))
        return rows[:k]

    def total_cost(self) -> float:
        cur = self._db.execute("SELECT COALESCE(SUM(cost),0) FROM trials WHERE state='done'")
        return cur.fetchone()[0]

    def history(self):
        """Done trials in completion order: [{objectives, feasible, scalar, cost}]."""
        rows = self._db.execute(
            "SELECT objectives,feasible,violation,scalar,cost FROM trials "
            "WHERE state='done' AND told_at IS NOT NULL ORDER BY told_at").fetchall()
        out = []
        for objs, feas, viol, scal, cost in rows:
            out.append({"objectives": json.loads(objs), "feasible": bool(feas),
                        "violation": viol or 0.0, "scalar": scal, "cost": cost})
        return out
