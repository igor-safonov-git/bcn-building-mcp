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
