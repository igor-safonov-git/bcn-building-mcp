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
