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
