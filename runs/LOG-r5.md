# Round 5 log (branch hillclimb-r5, base 614dc13 = fed9c42 + Habitaclia fixtures)

Runner: `runs/r5-eval.sh` / `runs/r5-bench.mjs` (same per-case `findListing` call as `benchmark.js`, top-10, mixed mode, cases sharded
over processes; also records every returned candidate's confidence). "wrong high" counts any returned candidate marked `high`
that is not the true building. "refused" = replay-cache misses not fetched.

**Constant refused lookups:** 14 Overpass URLs on Habitaclia train. overpass-api.de cannot be reached from this machine (broken
pipe after 8 s), so they cannot be recorded. They are identical in every run compared (the compare script checks the URL set).
ICGC (elevation) and one Open Data BCN request that the seeded cache lacked were recorded once and are replayed since.

| id | change | split | top-1 | top-3 | top-5 | MRR | wrong high (any rank) | refused | verdict |
|---|---|---|---|---|---|---|---|---|---|
| R5-0 | baseline 614dc13 | hab 136 | 68 | 95 | 106 | 0.6137 | 1 | 14 (Overpass) | |
| R5-0 | baseline 614dc13 | pisos 71 | 26 | 35 | 38 | 0.4368 | 1 | 0 | |

(The first, unfilled baseline pass gave pisos 25 / 36 / 38, 0.4309 with 45 refused ICGC lookups: not used.)

## R5-0 diagnostic (Habitaclia train)
- Recall@examined (true building's unit list read): 117/136 = 86.0 %. Reached (examined or in the top-10 anyway): 119/136.
- MRR among examined: 0.709 (68 rank 1; 109 of 117 in the top-10). So 17–19 cases are lost at retrieval, the rest at ranking.
- New-build 0/9 (only 1 of 9 examined):
  - 4 cases (one development, C/ Martin Luther King 39): the parcel is not in the Cadastre building layer at all; no certificate.
    It is an empty plot, reported under `anomalies`, never ranked.
  - 5 cases (4 buildings): parcel is in the map, 7–61 m from the pin, passes the pre-filter, has no certificate and 1–5 registered
    dwellings (undivided / works in progress). With `new_build` the year filter is off and there is often no year, so ~100+ parcels
    compete for ~35 unit-list reads; these get no "average flat size" points (too few dwellings) and sort behind the rest.
    Only the Escudellers parcel (5 dwellings) is examined (rank 9). Not a radius problem.

## R5-1 high-confidence uniqueness guard
The guard as specified (same exact ±0.05 pair in ≥2 buildings) changed nothing: neither wrong `high` had a literal shared pair.
Both came from whole-number listing figures (171/36, 176/37): another flat's certificate fell within ±0.05, the true building's
missed by 0.07–0.3. The guard therefore compares at the listing's precision (whole numbers: under one unit). Kept.
| id | split | top-1 | top-3 | top-5 | MRR | wrong high | refused |
|---|---|---|---|---|---|---|---|
| R5-1 | hab | 68 | 95 | 106 | 0.6137 | 0 | 14 |
| R5-1 | pisos | 26 | 35 | 38 | 0.4368 | 0 | 0 |

## R5-2 H2 term-frequency weighting (port of bf7063d) — KEPT, marginal
| split | top-1 | top-3 | top-5 | MRR | wrong high | refused |
|---|---|---|---|---|---|---|
| hab | 68→67 | 95→97 | 106→107 | 0.6137→0.6143 | 0 | 14→14 |
| pisos | 26→26 | 35→37 | 38→38 | 0.4368→0.4445 | 0 | 0 |
Hab: 7 cases better, 8 worse. The gain on Habitaclia is noise-level (+0.0006) and top-1 loses one; kept because the rule says
"improves MRR" and pisos does not regress. The refused-URL set differs by 3 Overpass bbox variants of the same queries.

## R5-3 H17 two-clash pre-filter (port of c7a972c) — REVERTED
Fairly measured this time (fill pass fetched 484 Habitaclia + 99 pisos Cadastre lists; only Overpass refused).
| split | top-1 | top-3 | top-5 | MRR | wrong high | refused |
|---|---|---|---|---|---|---|
| hab | 67→66 | 97→98 | 107→108 | 0.6143→0.6134 | 0 | 10 (Overpass) |
| pisos | 26→26 | 37→37 | 38→38 | 0.4445→0.4445 | 0 | 0 |
1 case better (miss→2), 2 worse (1→2, 8→miss). MRR and top-1 drop on Habitaclia, so the keep rule fails. 5 unit tests also
assert the old behaviour (not updated, change reverted).
