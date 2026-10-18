"""The modeling layer — a learned model of the system under optimization.

This is the "modeling software": instead of running an expensive real evaluation
for every candidate, LEARN a model of (config -> outcome) from the trials we've
already paid for, then query the model for free to rank/pre-screen candidates and
to drive Bayesian optimization. The microVM becomes the *confirmation* oracle;
the model is the *search* oracle (red-team RT4 / surrogate slice).

Dependency-free: a real Gaussian process (RBF kernel, Cholesky, predictive mean
+ variance) in pure Python, plus a cheap KNN fallback. A BoTorch-backed Model
can plug in behind the same `Model` interface (the `bo` extra) when the eval
count outgrows an O(n^3) pure-python GP.
"""
from __future__ import annotations

import math
from dataclasses import dataclass

from .space import Categorical, Float, Int, SearchSpace

_SQRT2PI = math.sqrt(2.0 * math.pi)


# --- config -> fixed-length normalized feature vector -----------------------
class FeatureEncoder:
    def __init__(self, space: SearchSpace):
        self.space = space
        self.cols = []  # (kind, name, extra)
        for name, p in space.params.items():
            if isinstance(p, (Float, Int)):
                self.cols.append(("num", name, p))
            elif isinstance(p, Categorical):
                for c in p.choices:
                    self.cols.append(("cat", name, c))
            if name in space.conditions:
                self.cols.append(("present", name, None))

    @property
    def dim(self) -> int:
        return len(self.cols)

    def encode(self, cfg: dict) -> list[float]:
        v = []
        for kind, name, extra in self.cols:
            if kind == "num":
                p = extra
                span = (p.high - p.low) or 1.0
                v.append((cfg[name] - p.low) / span if name in cfg else 0.5)
            elif kind == "cat":
                v.append(1.0 if cfg.get(name) == extra else 0.0)
            else:  # present flag for conditional params
                v.append(1.0 if name in cfg else 0.0)
        return v


@dataclass
class Prediction:
    mean: float
    std: float


# --- tiny linear algebra (symmetric PD) -------------------------------------
def _cholesky(A):
    n = len(A)
    L = [[0.0] * n for _ in range(n)]
    for i in range(n):
        for j in range(i + 1):
            s = sum(L[i][k] * L[j][k] for k in range(j))
            if i == j:
                L[i][j] = math.sqrt(max(A[i][i] - s, 1e-12))
            else:
                L[i][j] = (A[i][j] - s) / L[j][j]
    return L


def _solve_lower(L, b):
    n = len(b)
    z = [0.0] * n
    for i in range(n):
        z[i] = (b[i] - sum(L[i][k] * z[k] for k in range(i))) / L[i][i]
    return z


def _solve_lower_T(L, z):  # solve L^T x = z
    n = len(z)
    x = [0.0] * n
    for i in reversed(range(n)):
        x[i] = (z[i] - sum(L[k][i] * x[k] for k in range(i + 1, n))) / L[i][i]
    return x


class Model:
    def fit(self, configs: list[dict], y: list[float]) -> "Model":
        raise NotImplementedError

    def predict(self, config: dict) -> Prediction:
        raise NotImplementedError


class GPModel(Model):
    """Gaussian process regression, RBF kernel, from scratch. Models a scalar
    objective (minimized). Returns predictive mean + std, so acquisition
    functions (EI/UCB) get real uncertainty. Good to a few hundred points."""

    def __init__(self, encoder: FeatureEncoder, lengthscale: float = 0.35,
                 signal: float = 1.0, noise: float = 1e-2):
        self.enc = encoder
        self.ls = lengthscale
        self.sf = signal
        self.noise = noise
        self._fitted = False

    def _k(self, a, b):
        s = sum((ai - bi) * (ai - bi) for ai, bi in zip(a, b))
        return self.sf * math.exp(-0.5 * s / (self.ls * self.ls))

    def fit(self, configs, y):
        self.X = [self.enc.encode(c) for c in configs]
        n = len(y)
        self.ymean = sum(y) / n
        var = sum((yi - self.ymean) ** 2 for yi in y) / n
        self.ystd = math.sqrt(var) or 1.0
        yn = [(yi - self.ymean) / self.ystd for yi in y]
        K = [[self._k(self.X[i], self.X[j]) for j in range(n)] for i in range(n)]
        for i in range(n):
            K[i][i] += self.noise
        self.L = _cholesky(K)
        self.alpha = _solve_lower_T(self.L, _solve_lower(self.L, yn))
        self._fitted = True
        return self

    def predict(self, config) -> Prediction:
        if not self._fitted:
            return Prediction(0.0, 1.0)
        xs = self.enc.encode(config)
        ks = [self._k(xs, xi) for xi in self.X]
        mean = sum(k * a for k, a in zip(ks, self.alpha)) * self.ystd + self.ymean
        v = _solve_lower(self.L, ks)
        var = self.sf - sum(vi * vi for vi in v)
        std = math.sqrt(max(var, 0.0)) * self.ystd
        return Prediction(mean, std)


class KNNModel(Model):
    """Cheap fallback: k-nearest-neighbour regression with a distance-based
    uncertainty. No matrix work — scales to many points."""

    def __init__(self, encoder: FeatureEncoder, k: int = 5):
        self.enc = encoder
        self.k = k

    def fit(self, configs, y):
        self.X = [self.enc.encode(c) for c in configs]
        self.y = list(y)
        return self

    def predict(self, config) -> Prediction:
        if not getattr(self, "y", None):
            return Prediction(0.0, 1.0)
        xs = self.enc.encode(config)
        dists = sorted((sum((a - b) ** 2 for a, b in zip(xs, xi)), yi)
                       for xi, yi in zip(self.X, self.y))
        near = dists[: self.k]
        ys = [yi for _, yi in near]
        mean = sum(ys) / len(ys)
        var = sum((yi - mean) ** 2 for yi in ys) / len(ys)
        # inflate uncertainty with distance to the nearest neighbour
        spread = math.sqrt(var) + math.sqrt(near[0][0])
        return Prediction(mean, spread or 1.0)


# --- acquisition ------------------------------------------------------------
def _phi(z):
    return math.exp(-0.5 * z * z) / _SQRT2PI


def _Phi(z):
    return 0.5 * (1.0 + math.erf(z / math.sqrt(2.0)))


def expected_improvement(f_best: float, pred: Prediction, xi: float = 0.01) -> float:
    """EI for MINIMIZATION. Higher = more promising."""
    if pred.std <= 1e-12:
        return max(f_best - pred.mean - xi, 0.0)
    imp = f_best - pred.mean - xi
    z = imp / pred.std
    return imp * _Phi(z) + pred.std * _phi(z)
