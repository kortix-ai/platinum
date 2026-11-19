"""ascent — a general, domain-agnostic optimization / hill-climbing SDK.

One core (symbolic search space + ask/tell + pluggable backends + a portfolio
meta-optimizer + a durable study + a swarm runner). Point it at anything by
implementing one Evaluator. Platinum is just a future adapter.

See README.md. Reference implementation of FRAMEWORK.md §3-§4.
"""
from .decision import SequentialABTest, ebh, evalue_mean_positive
from .evaluator import Evaluator
from .experiment import run_switchback
from .feasibility import deb_key, dominates, pareto_front, scalarize
from .model import FeatureEncoder, GPModel, KNNModel, Prediction, expected_improvement
from .optimizer import LAHC, TPE, Optimizer, RandomSearch
from .portfolio import Portfolio
from .pruner import MedianPruner, NoPruner
from .runner import run
from .selection import race
from .space import Categorical, Float, Int, Param, SearchSpace
from .study import Study
from .surrogate import SurrogateBackend, prescreen
from .transfer import WarmStart, Warmstarted
from .types import Candidate, Pruned, Result

__version__ = "0.0.1"

__all__ = [
    "SearchSpace", "Param", "Float", "Int", "Categorical",
    "Result", "Candidate", "Pruned",
    "Evaluator", "Study", "run",
    "Optimizer", "RandomSearch", "LAHC", "TPE", "Portfolio", "SurrogateBackend",
    "MedianPruner", "NoPruner",
    "WarmStart", "Warmstarted",
    "FeatureEncoder", "GPModel", "KNNModel", "Prediction", "expected_improvement", "prescreen",
    "evalue_mean_positive", "ebh", "SequentialABTest", "run_switchback", "race",
    "deb_key", "scalarize", "dominates", "pareto_front",
]
