# Hill-climb log (train set, 71 cases)

Keep rule: MRR up, or MRR tied and top-3 up, and no category worse by more than one case.
"wrong high" = a top candidate marked `high` confidence that is not the true building.

## Harness changes before the baseline (not tuning)
- Record/replay cache (`HTTP_CACHE_DIR`), each case starts with an empty memory cache, unit index fills itself on demand
  (`PREINDEX_FILL_UNITS=1`), ground truth must be confirmed by the Cadastre.
- Determinism check: live first pass and two offline replays produced byte-identical reports and dumps.

Run with: `HTTP_CACHE_DIR=http-cache PREINDEX_DIR=index-out PREINDEX_FILL_UNITS=1`

| # | hypothesis / cause | change | top-1 | top-3 | MRR | wrong high | kept |
|---|---|---|---|---|---|---|---|
| 000 | baseline | none | 16 | 25 | 0.3172 | 2 of 3 high | — |
| 001 | 17 misses: truth never opened (38-unit-list cap) | examine every candidate the unit index holds | 16→16 | 25→25 | 0.3172→0.3151 | 2→2 | reverted (retest after scoring changes) |
| 002 | 46 outscored: certificates of other flats push the true building below uncertified ones | score = max(best certificate, year-only score) | 16→16 | 25→25 | 0.3172→0.3156 | 2→2 | reverted |
| 003 | is ranking by evidence better with default weights? | `--rank logodds` | 16→15 | 25→25 | 0.3172→0.3016 | 2→1 | reverted |
| 004 | weights are unfitted priors | `fit:lr` on the baseline dump, distance fixed (new `--fix dist`); 5-fold held-out MRR 0.322 vs 0.302 for defaults. `LR_TABLE_FILE=lr.fitted.json --rank logodds` | 16→22 | 25→28 | 0.3172→0.3686 | 2→0 | **kept** (in-sample: fitted on these cases) |
| 005 | 38-unit-list cap, retested with fitted weights | examine every indexed candidate | 22→22 | 28→28 | 0.3686→0.3668 | 0→0 | reverted |
| 006 | ICAEN area ≈ 0.82 × Cadastre unit built (4,273 pairs): built-only bands too high | areaPoints built→certificate: fit 0.80–0.98, close 0.70–1.08 | 22→22 | 28→27 | 0.3686→0.3687 (tie) | 0→0 | reverted |
| 007 | portals print whole numbers: 0 of 39 true buildings match exactly, 14 are within 1 unit | new energy signal `rounded` (whole listing figure, certificate within 1): +40 / +20 points, LR 30 / 8, never `high`. One test expectation changed on purpose (29.5 vs 30 is now `rounded`, was `close`) | 22→24 | 28→28 | 0.3686→0.3855 | 0→1 (from the rarity path, see 008) | **kept** |
| 008 | guard rail: `high` was granted to a unique ±2 % (now also `rounded`) pair | rarity gives `high` only if a certificate matches both exactly. One test changed on purpose ("a ±2% pair matching only ONE building stays high") | 24→24 | 28→28 | 0.3855→0.3855 | 1→0 (no `high` left on train) | **kept** (guard-rail fix, not an accuracy gain) |
| 009 | weights were fitted before the `rounded` level existed | refit on the 008 dump, distance fixed; held-out MRR 0.316 vs 0.311 for defaults (a very small margin) | 24→26 | 28→30 | 0.3855→0.4121 | 0→0 | **kept** by the rule, but the gain is in-sample and likely mostly over-fitting |
| 010 | unit-list cap, third try (after refit) | examine every indexed candidate | 26→26 | 30→30 | 0.4121→0.4113 | 0→0 | reverted |
| 011 | listings without a floor get no size check | new signal: share of the building's flats with the listed size (+8/+2/−6; LR 3/1.2/0.3) | 26→25 | 30→30 | 0.4121→0.4035 | 0→0 | reverted |
| 012 | other flats' certificates penalise the truth, retested under evidence ranking | score = max(best certificate, year-only) | 26→26 | 30→30 | 0.4121→0.4047 | 0→0 | reverted |
| 013 | buildings with many certificates match area/floor by chance | evidence N^-0.3 for best-of-N when no energy figure matches | 26→23 | 30→30 | 0.4121→0.3908 | 0→0 | reverted |
| 014 | some agencies type the built area twice as 'usable' (8 of 50 train) | ignore usable ≥ built | 26→26 | 30→30 | 0.4121→0.4120 | 0→0 | reverted |

Stopped after 014: five consecutive iterations (010–014) with no kept change. Holdout not looked at before this point.

## Round 2 (train only)

Clean base: the fitted ratios (`runs/lr.fitted.json`) and the `rounded` energy level (78e3d0c) are removed; the harness, caches
and the exact-match-only `high` rule (18cd028) stay. No weights are fitted in this round. Default settings throughout.

Keep rule: top-1, top-3 or MRR up with none of the three down, 0 wrong `high`, `npm test` passes, and a mechanism that makes sense
independently of the train cases.

| # | hypothesis / cause | change | top-1 | top-3 | MRR | wrong high | kept |
|---|---|---|---|---|---|---|---|
| R2-000 | baseline (clean base) | none | 16 | 25 | 0.3172 | 0 (no high) | — |
| R2-001 | certificates of other flats drag the true building down | when no certificate can be the listing's flat (floor or size rules all out, no energy agreement), score at least as an uncertified building | 16→16 | 25→25 | 0.3172→0.3128 | 0 | reverted |
| R2-002 | …and push it to the back of the unit-list queue (38 cap) | queue order: a negative certificate score counts as 0 | 16→16 | 25→25 | 0.3172→0.3165 | 0 | reverted |
| R2-003 | agents copy the built m² from the Cadastre | +10 when a flat on the claimed floor has the listed built m² (±1 m²). Value chosen from 3/6/10/15/25: every value raised train MRR (0.331–0.347); choosing by 5-fold CV gives held-out MRR 0.325 vs 0.317, top-3 29 vs 25, top-1 15 vs 16 | 16→18 | 25→29 | 0.3172→0.3429 | 0 | **kept** |
| R2-004 | mixed-use parcels filed under their main use are dropped | keep a non-residential parcel that has registered dwellings | 16→16 | 25→25 | +0.0001 (one case, rank 15→14) | 0 | reverted (noise; the office-coded miss has 0 dwellings on the map) |
| R2-005 | Cadastre attic levels (`+1`, `+2`) are not read as ático / top floor | parse `+N` unit floors as ático | 18→18 | 29→29 | 0.3429→0.3405 | 0 | reverted (a real parsing gap, but no train gain) |
| R2-006 | ground-floor flats are coded EN / PR, so "bajo" finds no flat | read the neighbouring low-floor code when the claimed one is absent | 18→18 | 29→28 | 0.3429→0.3409 | 0 | reverted |
| R2-007 | other flats' certificates, retested after 003 | same as R2-001 | 18→18 | 29→29 | 0.3429→0.3384 | 0 | reverted |
| R2-008 | the listing's usable area is often the certificate's area | 35 points (not 25) when they agree within 1 m² | 18→17 | 29→28 | 0.3429→0.3353 | 0 | reverted |

Stopped after R2-008: five consecutive iterations (004–008) without a kept change. The holdout set was not read or run before
this point in Round 2.
