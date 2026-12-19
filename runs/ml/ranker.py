"""Gradient-boosted re-ranker over the candidates find_listing returns. Offline experiment.

  ~/Code/bcn-ml-venv/bin/python runs/ml/ranker.py runs/ml/dump-*.json

Each dump is a runs/r7-bench.mjs result written with R7_TOP=60: per case the candidates with the hand score, the distance,
and the reasons. The model re-orders those candidates; a true building that is not among them stays a miss for both rankers.
Reported: the hand score against the model, out of sample (grouped k-fold by case), per portal; and a transfer test that
trains on the portals named in TRAIN_PORTALS and tests on the others.
"""
import json, re, sys, os, collections
import numpy as np
import lightgbm as lgb

FIX = os.path.join(os.path.dirname(__file__), "..", "..", "fixtures")
SEEDS = [1, 2, 3]
FOLDS = 5
TRAIN_PORTALS = {"habitaclia", "pisos"}

def norm(w):
    w = re.sub(r"\d+([.,]\d+)?", "N", w)
    w = re.sub(r"\(.*$", "", w)
    w = re.sub(r"floor \S+( planta)?( exterior| interior)?", "floor F", w)
    w = re.sub(r"from .*$", "from X", w)
    w = re.sub(r"fits .*$", "fits X", w)
    w = re.sub(r"outside .*$", "outside barri", w)
    w = re.sub(r"letter [A-G]$", "letter L", w)
    return w.strip()[:70]

NUM = {
    "ent": r"entrance on the listed street is (\d+) m",
    "box": r"map pin at the address, (\d+) m from",
    "yeardiff": r"year \d+ \(±(\d+)\)",
    "fit_n": r"(\d+) of \d+ flats",
    "fit_m": r"\d+ of (\d+) flats",
    "rare": r"only (\d+) buildings in a",
    "regdays": r"\((\d+) days before the search",
    "plot_m2": r"plot of (\d+) m²",
}

def facts_by_id():
    out = {}
    for f in os.listdir(FIX):
        if not f.endswith(".json"): continue
        try: cases = json.load(open(os.path.join(FIX, f))).get("cases", [])
        except Exception: continue
        for c in cases: out.setdefault(c["id"], c.get("facts", {}))
    return out

def load(paths):
    facts = facts_by_id()
    cases = []
    for p in paths:
        for r in json.load(open(p))["results"]:
            if not r.get("candidates"): r["candidates"] = []
            cases.append((r, facts.get(r["id"], {})))
    return cases

def build(cases):
    keycount = collections.Counter()
    for r, _ in cases:
        for c in r["candidates"]:
            for k in {norm(w) for w in c["why"]}: keycount[k] += 1
    keys = [k for k, n in keycount.items() if n >= 30]
    kidx = {k: i for i, k in enumerate(keys)}
    names = (["score", "d", "ex", "icaen", "n_why"] + list(NUM) + ["on_building"]
             + ["score_gap", "score_rank", "d_rank", "d_gap", "ent_rank", "box_rank"]
             + ["pin_exact", "pin_jit", "has_year", "has_energy", "has_floor", "has_usable", "new_build", "area", "n_cand", "in_radius"]
             + ["k:" + k for k in keys])
    X, y, g, meta = [], [], [], []
    for r, f in cases:
        cs = r["candidates"]
        if not cs:
            meta.append((r["id"], 0, False)); g.append(0); continue
        scores = np.array([c["score"] for c in cs], float)
        ds = np.array([c["d"] if c.get("d") is not None else np.nan for c in cs], float)
        nums = {n: np.array([next((float(m.group(1)) for w in c["why"] for m in [re.search(rx, w)] if m), np.nan) for c in cs]) for n, rx in NUM.items()}
        onb = np.array([any("at the address, on this" in w for w in c["why"]) for c in cs], float)
        nums["box"] = np.where(onb == 1, 0.0, nums["box"])
        rank = lambda a: np.argsort(np.argsort(np.where(np.isnan(a), 1e9, a))).astype(float)
        kwh, co2 = f.get("energyKwhM2"), f.get("co2KgM2")
        ctx = [float(r.get("pinKind") == "exact"), float(r.get("pinKind") == "jittered"), float(bool(f.get("yearBuilt"))),
               float(kwh is not None and 5 < kwh < 900), float(bool(f.get("floor"))), float(bool(f.get("usableM2"))),
               float(bool(f.get("newBuild"))), float(f.get("areaM2") or f.get("builtAreaM2") or np.nan), float(len(cs)), float(r.get("inRadius") or np.nan)]
        for i, c in enumerate(cs):
            row = [scores[i], ds[i], float(c.get("ex", 0)), float("icaen" in (c.get("src") or "")), float(len(c["why"]))]
            row += [nums[n][i] for n in NUM] + [onb[i]]
            row += [scores[i] - scores.max(), rank(-scores)[i], rank(ds)[i], ds[i] - np.nanmin(ds) if not np.all(np.isnan(ds)) else np.nan, rank(nums["ent"])[i], rank(nums["box"])[i]]
            row += ctx
            flags = [0.0] * len(keys)
            for k in {norm(w) for w in c["why"]}:
                if k in kidx: flags[kidx[k]] = 1.0
            X.append(row + flags); y.append(int(bool(c["hit"])))
        g.append(len(cs)); meta.append((r["id"], len(cs), any(c["hit"] for c in cs)))
    return np.array(X, float), np.array(y), g, meta, names

PARAMS = dict(objective="lambdarank", metric="None", learning_rate=0.05, num_leaves=8, min_data_in_leaf=15, feature_fraction=0.7,
              bagging_fraction=0.8, bagging_freq=1, lambda_l2=5.0, lambdarank_truncation_level=10, verbose=-1)
ROUNDS = 250

def fit(X, y, g, seed, cols):
    return lgb.train({**PARAMS, "seed": seed}, lgb.Dataset(X[:, cols], label=y, group=g), ROUNDS)

def portal(cid): return cid.split("-")[0]

def main():
    cases = load(sys.argv[1:])
    X, y, g, meta, names = build(cases)
    off = np.concatenate([[0], np.cumsum(g)])
    n = len(meta)
    print(f"cases {n}, candidates {len(y)}, features {len(names)}; truth among the candidates in {sum(m[2] for m in meta)} cases")
    variants = {"model (hand score + features)": list(range(len(names))),
                "model (no hand score)": [i for i, nm in enumerate(names) if nm not in ("score", "score_gap", "score_rank")]}

    def rank_of(pred, i):
        a, b = off[i], off[i + 1]
        if a == b or not y[a:b].any(): return None
        order = np.argsort(-pred[a:b], kind="stable")
        return int(np.where(y[a:b][order] == 1)[0][0]) + 1

    def table(title, ranks_by_name, idx):
        print(f"\n== {title}")
        ports = sorted({portal(meta[i][0]) for i in idx}) + ["ALL"]
        for nm, ranks in ranks_by_name.items():
            cells = []
            for p in ports:
                ii = [i for i in idx if p == "ALL" or portal(meta[i][0]) == p]
                t1 = np.mean([[1 if (rk[i] or 99) <= 1 else 0 for i in ii] for rk in ranks]) * len(ii)
                t3 = np.mean([[1 if (rk[i] or 99) <= 3 else 0 for i in ii] for rk in ranks]) * len(ii)
                cells.append(f"{p} {t1:.1f}/{t3:.1f} of {len(ii)} ({100 * t3 / len(ii):.1f} %)")
            print(f"{nm:32s} top1/top3  " + " | ".join(cells))

    hand = {i: rank_of(X[:, 0] - 1e-9 * np.arange(len(y)), i) for i in range(n)}

    # 1. grouped k-fold over every case, stratified by portal
    res = {"hand score": [hand]}
    for nm, cols in variants.items():
        res[nm] = []
        for seed in SEEDS:
            rng = np.random.default_rng(seed); fold = np.zeros(n, int)
            for p in {portal(m[0]) for m in meta}:
                ii = [i for i in range(n) if portal(meta[i][0]) == p]; rng.shuffle(ii)
                for k, i in enumerate(ii): fold[i] = k % FOLDS
            rk = {}
            for k in range(FOLDS):
                tr = [i for i in range(n) if fold[i] != k and g[i] and meta[i][2]]
                rows = np.concatenate([np.arange(off[i], off[i + 1]) for i in tr])
                m = fit(X[rows], y[rows], [g[i] for i in tr], seed, cols)
                for i in np.where(fold == k)[0]:
                    if not g[i]: rk[i] = None; continue
                    pred = np.full(len(y), -1e9); pred[off[i]:off[i + 1]] = m.predict(X[off[i]:off[i + 1]][:, cols]); rk[i] = rank_of(pred, i)
            res[nm].append(rk)
    table(f"{FOLDS}-fold cross-validation over all cases, mean of {len(SEEDS)} seeds (out of sample for the model)", res, range(n))

    # 2. transfer: train on some portals, test on the others
    tr = [i for i in range(n) if portal(meta[i][0]) in TRAIN_PORTALS and g[i] and meta[i][2]]
    te = [i for i in range(n) if portal(meta[i][0]) not in TRAIN_PORTALS]
    if tr and te:
        rows = np.concatenate([np.arange(off[i], off[i + 1]) for i in tr])
        res2 = {"hand score": [hand]}
        for nm, cols in variants.items():
            res2[nm] = []
            for seed in SEEDS:
                m = fit(X[rows], y[rows], [g[i] for i in tr], seed, cols); rk = {}
                for i in te:
                    if not g[i]: rk[i] = None; continue
                    pred = np.full(len(y), -1e9); pred[off[i]:off[i + 1]] = m.predict(X[off[i]:off[i + 1]][:, cols]); rk[i] = rank_of(pred, i)
                res2[nm].append(rk)
        table(f"transfer: trained on {sorted(TRAIN_PORTALS)}, tested on the other portals", res2, te)

    # 3. what the model uses
    rows = np.concatenate([np.arange(off[i], off[i + 1]) for i in range(n) if g[i] and meta[i][2]])
    m = fit(X[rows], y[rows], [g[i] for i in range(n) if g[i] and meta[i][2]], 1, variants["model (hand score + features)"])
    gain = m.feature_importance("gain"); top = np.argsort(-gain)[:15]
    print("\n== top features by gain (model with the hand score, fitted on all cases)")
    for i in top: print(f"  {100 * gain[i] / gain.sum():5.1f} %  {names[i]}")

main()
