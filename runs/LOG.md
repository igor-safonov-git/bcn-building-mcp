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

## Round 3 (train only)

Base: `227b206` (Round 2 final). Branch `hillclimb-r3`. Default settings throughout; all figures are `benchmark.js` without
`--dump` (top 10), so the baseline MRR is 0.338 (the Round 2 table's 0.343 was a top-30 `--dump` run of the same build).

Keep rule: MRR up, or MRR tied and top-3 up, no category worse by more than one case, 0 wrong `high`, `npm test` passes, a
mechanism that does not depend on the train cases; a numeric value that is tuned must also survive 5-fold CV. Iterations ran
on a sharded copy of the benchmark (8 processes), checked to reproduce `benchmark.js` exactly. When a change altered which
unit lists were read, they were recorded live first and the figures taken from an offline replay. No change produced any
`high` answer, so "0 wrong `high`" holds because nothing was claimed.

| # | hypothesis / cause | change | top-1 | top-3 | MRR | kept |
|---|---|---|---|---|---|---|
| R3-000 | baseline | none | 18 | 29 | 0.338 | — |
| R3-001 | descriptions name the street; nothing scores it | candidates' registered street names searched in the text (street word required; "near X" and the advertiser's office ignored): +40, also in the unit-list queue. CV: 40 picked in 4 of 5 folds, held-out MRR 0.382, top-3 33, top-1 20 | 18→21 | 29→33 | 0.338→0.389 | **kept** |
| R3-002 | some texts give the house number too | +40 more when the number after the street is the candidate's own (not tuned; one train case) | 21→22 | 33→34 | 0.389→0.401 | **kept** |
| R3-003 | listings without a floor get no size check | a flat anywhere with exactly the listed built m² (±1): the existing +10. 3, 6 and 10 give the same result | 22→23 | 34→34 | 0.401→0.408 | **kept** |
| R3-004 | joint unit match | bonus when the certificate's own unit has exactly the listed built m² on the listed floor (3/6/10/15/25) | 23→24 | 34→32 | 0.408→0.408 | reverted (top-3 down; CV MRR 0.396) |
| R3-005 | energy contradictions: the listing's certificate is often not registered nearby, and every certified building pays for it | if no certificate in the circle agrees with both figures, mismatches cost nothing (still reported; matches still count) | 23→24 | 34→34 | 0.408→0.417 | **kept** |
| R3-006 | `+1` / `+2` Cadastre levels not read as ático / sobreático | parse them (retest of R2-005) | 24→24 | 34→34 | 0.417→0.415 | reverted |
| R3-007 | portals print whole numbers | no miss penalty under 1 unit from a whole-number figure (no points added) | 24→25 | 34→34 | 0.417→0.424 | **kept** |
| R3-008 | certificates of other floors push a building below uncertified ones | floor such a certificate score at the year-only score | 25→25 | 34→34 | 0.424→0.424 | reverted (no change) |
| R3-009 | "parking in the building" is unused | ± points by whether the unit list has parking spaces | 25→25 | 34→34 | 0.424→0.424 | reverted (no change) |
| R3-010 | certificate area typed as "built" | bonus when certificate area = listed m² (4/8/15) | 25→26 | 34→34 | 0.424→0.432 | reverted (CV MRR 0.411, top-1 24) |
| R3-011 | elevator against building height | "con ascensor" vs ≤2 floors, "sin ascensor" vs ≥7 floors | 25→25 | 34→34 | 0.424→0.420 | reverted |
| R3-012 | "Inmueble situado en nou de la rambla de Barcelona" has no street word | accept names of 2+ words after "situado en" before the town or a number (one train case) | 25→26 | 34→35 | 0.424→0.436 | **kept** |
| R3-013 | listings with CO₂ far above kWh | swap a reversed pair, drop an impossible CO₂ | 26→26 | 35→35 | 0.4364→0.4360 | reverted |
| R3-014 | same, without the swap | ignore CO₂ above half the kWh figure and report it | 26→26 | 35→35 | 0.4364→0.4368 | **kept** as a correctness rule; the train gain is noise |
| R3-015 | a fresh certificate on the listed floor and size is likely this sale's | extra points (3/6/12) | 26→26 | 35→35 | 0.437→0.437 | reverted (no change) |

Stopped after R3-015: the 15-iteration limit. The holdout set was not read or run before this point in Round 3.
