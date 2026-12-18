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

**Mistake, fixed:** commit 4241b25 (R5-3 log) said the code was reverted but still carried H17 (`git apply --3way` had staged
it). Removed in the following commit. The H17 numbers above are valid (measured with H17 applied against R5-2). A first H13
screen and measurement were run with H17 underneath; they were discarded and H13 re-measured on the clean base.

## R5-4 H13 pin-distance prior — KEPT
Penalty only: 0 up to 110 m (≈ 95th percentile of real Habitaclia train pin error, 106 m), linear to −25 at 180 m, off when
`pin.snappedLikely`. Not used for examination order (added nothing in the screen).
| split | top-1 | top-3 | top-5 | MRR | wrong high | refused |
|---|---|---|---|---|---|---|
| hab | 67→73 | 97→99 | 107→108 | 0.6143→0.6440 | 0 | 14→14 (Overpass) |
| pisos | 26→29 | 37→38 | 38→39 | 0.4445→0.4703 | 0 | 0 |
18 better / 1 worse on hab, 6 / 1 on pisos.
Caveats: (1) threshold and size were picked from several variants on these same train sets; (2) pisos pins are synthetic,
85–110 m from the truth, so a 110 m free zone never penalises a true pisos building by construction; (3) shapes that reward
nearness helped Habitaclia and hurt pisos, and were not used.

## R5-5 H14 street frontage — KEPT
With a listed street (and a pin that is not snapped), one Cadastre address request; a parcel gets up to +8 (σ = 60 m) by the
distance from the pin to its nearest entrance on that street.
| split | top-1 | top-3 | top-5 | MRR | wrong high | refused |
|---|---|---|---|---|---|---|
| hab | 73→75 | 99→102 | 108→110 | 0.6440→0.6600 | 0 | 14→14 (Overpass) |
| pisos | 29 | 38 | 39 | 0.4703 | 0 | 0 |
9 better, 0 worse. **pisos cases carry no `street` fact, so pisos says nothing about this change.**
Also screened (hab, unfilled): using the entrance distance only inside the H13 penalty (0.6442, no gain); the same bonus on the
footprint-centre distance as a control (0.6512); σ 40 / 90, weight 5 / 14 (0.650–0.663). Middle setting taken, not the best.
Only 24/126 pins lie within 10 m of an entrance on the listed street; median pin-to-street-entrance distance 27 m.

## R5-6 H11 barri polygons — KEPT (very small)
73 barris from Open Data BCN (CC BY 4.0) via the CKAN datastore API (the file download answered 403), simplified to ~5 m,
20 KB gzipped in public-data/. New optional input `neighbourhood` (falls back to portalMetadata). −15 for a parcel > 30 m
outside the stated barri; examination order unchanged.
The barri is not a fixture fact: the benchmark reads it from the second part of a Habitaclia case's `note` when that is one
of the official barris (`factsOf`), 135/136 train cases, 0/71 pisos. Fixtures untouched.
On train, the stated barri contains the true building in 105 of 106 cases checked.
| split | top-1 | top-3 | top-5 | MRR | wrong high | refused |
|---|---|---|---|---|---|---|
| hab | 75 | 102 | 110→111 | 0.6600→0.6606 | 0 | 14 (Overpass) |
| pisos | 29 | 38 | 39 | 0.4703 | 0 | 0 |
Screened penalty 15 / 30, margin 0 / 30 m, with and without examining out-of-barri parcels last: all 0.6618 (unfilled).

## R5-7 building-structure cues
Screened one at a time on top of R5-6 behind a temporary env switch (unfilled; a few new ICGC lookups refused); the two
candidates were then re-run filled and clean.
| sub | cue | hab MRR (from 0.6606) | pisos MRR (from 0.4703) | verdict |
|---|---|---|---|---|
| 7a-number | "última planta" + numbered floor vs building top floor, ±8 | 0.6606 (no change) | 0.4703 | not kept |
| 7a-ático | ático/sobreático listing vs attic floor code, +8 / −4 | 0.6643 (1 better, 0 worse) | 0.4703 | **kept** |
| 7b | parking / trastero in the building vs units of that use, ±6 | 0.6602 (1 worse) | 0.4703 | reverted |
| 7c | EN/PR: a neighbouring floor's flats fit the size, +6 | 0.6668 (3 better) | 0.4577 (top-1 29→27) | reverted (pisos) |
| 7d-units | "N vecinos por planta" vs flats per floor, ±6 | 0.6606 (no change; 1–2 cases carry the cue) | 0.4703 | not kept |
| 7d-ground | bajo listing, no home on the ground floor, −10 | 0.6643→0.6662 (2 better, 1 worse) | 0.4703→0.4684 (1 / 1) | **kept, marginal** |
7d-ground: top-3 102→103, top-5 111→112 on hab, but one case drops 5→miss; pisos change is one rank 2→3 against one 6→5.
Meets the rule; it is noise-level.

## R5-8 quietness / arterial cues — SKIPPED (not measured)
Habitaclia cases already name the street, so candidates mostly share its noise level, and "tranquilo" is routine listing
language. Little expected signal for another data dependency in scoring.

## Final verification and holdout (single run, code frozen at 8ef78c8)
npm run build, npm test (306/306), npm run build:worker: pass. Baseline run from a temporary worktree of 614dc13 (removed
afterwards). Fill pass with all hosts, then clean mixed pass (`runs/r5-holdout.sh`); baseline Habitaclia was re-run once to
record one Open Data BCN answer that had failed transiently. Only Overpass refused (3 per build on Habitaclia holdout).
| split | build | top-1 | top-3 | top-5 | MRR | wrong high |
|---|---|---|---|---|---|---|
| hab holdout | base → final | 28→30 | 40→44 | 45→46 | 0.5958→0.6309 | 0→0 |
| pisos holdout | base → final | 9→8 | 13→16 | 16→16 | 0.3776→0.3796 | 0→0 |
See REPORT-r5.md.
