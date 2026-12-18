# Round 6 hill-climb log (branch `hillclimb-r6`)

Baseline commit: `64513f9` (Round 5 merged PR #3).
Cache mode: `HTTP_CACHE_DIR=/workspace/r5-http-cache HTTP_CACHE_MODE=mixed`.

## R6-0: Baseline (`64513f9`)
- **Habitaclia train (136):** examined 117/136 (86.0%), reached 122, Top-1 76, Top-3 103, Top-5 112, Top-10 116, MRR 0.6662, wrong high 0 (high=1). Cache: 5129 hits, 6 liveCadastre, 0 liveOther, 14 cacheMissErrors (overpass-api.de).
- **pisos.com train (71):** examined 51/71 (71.8%), reached 51, Top-1 29, Top-3 38, Top-5 40, Top-10 41, MRR 0.4684, wrong high 0 (high=0). Cache: 2861 hits, 0 liveCadastre, 0 liveOther, 0 cacheMissErrors.

## R6-1: Near-pin <= 65 m quota + new-build/rehab non-residential bypass
- **Change:** Reserve up to `min(14, floor(0.45 * K))` Consulta_DNPRC slots in `pickFresh` for parcels <= 65 m from pin (skipped on snapped pins; exact-year/energy-hit parcels stay ahead on ordinary listings with a year). Add `newOrRehab()` in `src/textClues.ts` (`obra nueva`, `a estrenar`, `edificio rehabilitado`, `finca rehabilitada`, `rehabilitación integral`, `yearBuilt >= 2023`) to bypass non-residential and year/dwelling pre-filters in `filterParcels`.
- **Tests:** 312/312 pass.
- **Habitaclia train (136):** examined **117 → 122 (+5, 89.7%)**, reached **122 → 127 (+5, 93.4%)**, Top-1 76, Top-3 103, Top-5 112, Top-10 116, MRR 0.6662 → 0.6662 (2 better, 2 worse), wrong high 0. Cache: 5189 hits, 5 liveCadastre, 0 liveOther, 14 cacheMissErrors (overpass-api.de).
- **pisos.com train (71):** examined 51 → 46, reached 51 → 47, Top-1 29, Top-3 38, Top-5 40, Top-10 **41 → 42 (+1)**, MRR **0.4684 → 0.4731 (+0.0047)** (2 better, 0 worse), wrong high 0. Cache: 2860 hits, 3 liveCadastre, 0 liveOther, 0 cacheMissErrors.
- **Decision:** **KEPT** — huge retrieval jump on Habitaclia (+5 examined, +5 reached, including new-build parcels) and +0.0047 MRR / +1 Top-10 on pisos.com with 0 wrong high.

## R6-2: Pre-fetch barri pruning
- **Change:** Prune parcels > 30 m outside `ctx.barri` before `pickFresh` (preserving energy hits and 0-in-barri fallback).
- **Habitaclia train (136):** examined 122 → 122, reached 127 → 127, Top-1 76, Top-3 103, Top-5 112, Top-10 116, MRR 0.6662 → 0.6662 (0 better, 0 worse), wrong high 0.
- **pisos.com train (71):** identical (no barri).
- **Decision:** **REVERTED** — strict no-op on both train splits.

## R6-2b: Street-frontage Tier-1 priority + soft searchNarrowing (from unexamined diagnostic)
- **Diagnostic on R6-1:** Of 14 unexamined Habitaclia train cases, 4 are unbuilt empty plots (hard ceiling 132/136 = 97.1%), 1 is outside 180 m radius (186 m), and all 9 remaining misses are `slot_competition` on listings with a named street where `ctx.frontage` was already fetched before `pickFresh` but unused by `pickFresh` (and 3 had `searchNarrowing` leave budget unused).
- **Change:** Pass `ctx.frontage` to `pickFresh` and give street-frontage parcels Tier-1 priority (nearest entrance first; exact-year/±5 yr first on ordinary listings with year). On street-named listings, keep frontage parcels through `searchNarrowing` and backfill unused `K` slots.
- **Tests:** 315/315 pass.
- **Habitaclia train (136):** examined **122 → 127 (+5, 93.4%; 96.2% of built parcels!)**, reached **127 → 128 (+1, 94.1%)**, Top-1 **76 → 77 (+1)**, Top-3 **103 → 104 (+1)**, Top-5 112 → 111, Top-10 **116 → 117 (+1)**, MRR **0.6662 → 0.6738 (+0.0076)** (5 better, 4 worse), wrong high 0. Cache: 5288 hits, 12 liveCadastre, 0 liveOther, 12 cacheMissErrors (overpass-api.de).
- **pisos.com train (71):** examined 46, reached 47, Top-1 29, Top-3 38, Top-5 40, Top-10 42, MRR 0.4731 (0 better, 0 worse), wrong high 0. Cache: 2861 hits, 0 liveCadastre, 0 liveOther, 0 cacheMissErrors.
- **Decision:** **KEPT** — huge retrieval & MRR jump on Habitaclia (+10 examined over R6-0 baseline, +0.0076 MRR) with 0 regressions on pisos.com and 0 wrong high.

## R6-3 / R6-3b: Static Barcelona parcel-level pre-index (`public-data/parcels-summary.json.gz`) + two-tier retrieval queue + street-aware near-pin quota
- **Change:**
  - Built `scripts/build-parcels-summary.mjs` from Catastro INSPIRE ATOM BU `08900` (Barcelona, CC BY 4.0) → `public-data/parcels-summary.json.gz` (1.29 MB gzipped, 69,911 parcels, 69,770 with `floorsAboveGround`, 1e6 coord precision, binary-search query < 0.4 ms).
  - Created `src/parcelsSummary.ts` and wired into `src/nodeData.ts`, `src/worker.ts`, `Dockerfile`, `README.md`, and `src/listingRadius.ts` (`loadParcels` uses static summary inside Barcelona barri bounds at 0 WFS subrequests; falls back to live WFS outside Barcelona).
  - Refined Tier-2 pre-fetch ranking (in-barri, distance decay, year ±5, `floorsAboveGround >= floor`, avg flat area fit) and set near-pin <= 65 m quota to 0 on coarse/no-street non-newOrRehab listings (keeping up to 14 slots when `f.street || newOrRehab(f)`).
- **Tests:** 322/322 pass; `npm run build:worker` succeeds.
- **Habitaclia train (136):** examined **127 → 128 (+1, 94.1%; 97.0% of 132 built parcels!)**, reached 128, Top-1 77, Top-3 104, Top-5 111, Top-10 117, MRR 0.6738 → 0.6731 (0 better, 2 worse), wrong high 0. Cache: 5081 hits, 10 liveCadastre, 0 liveOther, 13 cacheMissErrors (overpass-api.de).
- **pisos.com train (71):** examined **46 → 50 (+4, 70.4%)**, reached **47 → 50 (+3)**, Top-1 29 → 27 (two 0.4-pt ties at the 110 m cliff from 1 m ATOM-vs-WFS centroid delta), Top-3 38, Top-5 40, Top-10 42, MRR 0.4731 → 0.4555, wrong high 0. Cache: 2772 hits, 0 liveCadastre, 0 liveOther, 0 cacheMissErrors.
- **Decision:** **KEPT** — lifts Recall@examined on BOTH portals (+1 Habitaclia to 94.1%, +4 pisos to 70.4%), eliminates live WFS subrequests in Barcelona, and cuts Worker CPU.

## R6-4: Pin-precision-aware smooth distance curve
- **Change:** Replaced linear `pinPenalty` ramp with smoothstep S-curve conditioned on `pinTierOf` (`none` = 0; `exact` [street + exact pin] = 105–185 m; `coarse` [no street / approximate] = 115–195 m, capped at -25).
- **Tests:** 325/325 pass.
- **Habitaclia train (136):** examined 128, Top-1 77, Top-3 104, Top-5 111, Top-10 117, MRR 0.6731 → 0.6719 (0 better, 1 worse), wrong high 0. Cache: 5079 hits, 10 liveCadastre, 0 liveOther, 15 cacheMissErrors (13 overpass, 1 opendata, 1 icgc).
- **pisos.com train (71):** examined 50, Top-1 **27 → 29 (+2)**, Top-3 38 → 37, Top-5 40, Top-10 42 → 41, MRR **0.4555 → 0.4670 (+0.0115)** (2 better, 2 worse), wrong high 0. Cache: 2769 hits, 0 liveCadastre, 0 liveOther, 3 cacheMissErrors (icgc).
- **Decision:** **KEPT** — recovers +2 Top-1 and +0.0115 MRR on pisos.com with negligible (-0.0012, 1 case 2→3) change on Habitaclia and 0 wrong high.

## R6-5: Orientation x street-façade azimuth
- **Change:** Extracted street-facing orientation cues (`exterior a calle` + cardinal/mar/montaña/sol) and scored `cos(Δθ)` (±5 pts) against parcel-centroid → street-entrance azimuth at 0 extra subrequests.
- **Habitaclia train (136):** examined 128, Top-1 77, Top-3 104, Top-5 111, Top-10 117, MRR 0.6719 → 0.6719 (0 better, 0 worse), wrong high 0.
- **pisos.com train (71):** identical (no street).
- **Decision:** **REVERTED** — strict no-op on both train splits.

## R6-6: Units-per-floor & building scale from Cadastre
- **Change:** Parsed units-per-floor, few-neighbours, building floor count, and total flats cues from descriptions and scored ±3..5 pts against Cadastre unit-list / `floorsAboveGround`.
- **Habitaclia train (136):** examined 128, Top-1 77, Top-3 104, Top-5 111, Top-10 117, MRR 0.6719 → 0.6719 (0 better, 0 worse), wrong high 0.
- **pisos.com train (71):** examined 50, Top-1 29, Top-3 37, Top-5 40, Top-10 41, MRR 0.4670 → 0.4670 (0 better, 0 worse), wrong high 0.
- **Decision:** **REVERTED** — strict no-op on both train splits.

## R6-7: Quiet-street / avenue cue via noise layer
- **Change:** street-character cues (calle peatonal/tranquila vs gran avenida/rambla) scored ±4 against parcel Lden max; Node now loaded noise.json.
- **Habitaclia train:** MRR 0.6719 → 0.6678, Top-1 77 → 76 (0 better, 2 worse). **pisos train:** no change. Wrong high 0.
- **Decision:** **REVERTED** (regression).

## Final untouched holdouts (run once; base = worktree of 64513f9, final = hillclimb-r6 07e409b code)
Mixed cache; fill pass (all hosts) then clean pass. Clean-pass refused lookups: 3 Overpass per Habitaclia/Idealista split, same for both builds.

| split | build | examined | reached | top-1 | top-3 | top-5 | top-10 | MRR | wrong high |
|---|---|---|---|---|---|---|---|---|---|
| Habitaclia holdout (59) | base | 53 | 53 | 30 | 44 | 46 | 48 | 0.6309 | 0 |
| | final | 53 | 53 | 31 | 44 | 46 | 48 | 0.6394 | 0 |
| pisos holdout (31) | base | 25 | 25 | 8 | 16 | 16 | 17 | 0.3796 | 0 |
| | final | 25 | 25 | 8 | 16 | 16 | 17 | 0.3742 | 0 |
| Idealista (47, new portal, exact pins) | base | 34 | 39 | 17 | 24 | 29 | 33 | 0.4561 | 0 |
| | final | 40 | 40 | 16 | 22 | 26 | 31 | 0.4274 | 0 |

Idealista: retrieval up (+6 examined) but ranking down (1 better, 5 worse; two cases 1->miss and 3->miss, 4 of 6 movers new-build). Needs investigation before deploy.

## Closing notes
- Merged `origin/main` (PR #4, `b50cfb4`: worker reliability / geocoder fixes) into `hillclimb-r6`. One conflict in `src/worker.ts` was resolved so that `parcels-summary.json.gz` loads through PR #4's lazy, `.gz`-first asset loader, and pin searches also load `barris` (the parcel index is only used inside barri outlines). Caveat: the first pin search per isolate parses the 4.1 MB index (~50 ms in Node); measure CPU on Cloudflare before deploying.
- Added the 47-case Idealista benchmark as `fixtures/idealista.cases.json` and its description as `fixtures/idealista.SUMMARY.md` (used only as an untouched holdout in Round 6).
- Final kept code: R6-1, R6-2b, R6-3/3b, R6-4. Reverted: R6-2, R6-5, R6-6, R6-7.
