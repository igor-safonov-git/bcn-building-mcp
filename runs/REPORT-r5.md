# Round 5 report (branch `hillclimb-r5`)

Baseline = `614dc13` (`fed9c42` + Habitaclia fixtures). Final = `8ef78c8`. Full per-experiment notes: `runs/LOG-r5.md`.

## Verdict

**Worth shipping for listings that name a street and barri (the Habitaclia shape); no measurable effect either way without them.**

- Habitaclia holdout (59, never used before the final run): MRR 0.596 → 0.631, top-1 28 → 30, top-3 40 → 44, 9 cases better and
  2 worse. No holdout building appears in train. The 95 % bootstrap interval of the MRR change is [−0.000, +0.075], so it is
  positive but not firmly established on 59 cases, and about two thirds of the train gain (+0.053).
- pisos.com holdout (31): flat. MRR 0.378 → 0.380 (interval −0.046 to +0.044), top-1 9 → 8, top-3 13 → 16. The pisos train gain
  (+0.032) did **not** carry over. These cases have no street or barri, and their pins are synthetic.
- Wrong `high`: 0 at every rank on all four splits for the final build. The baseline had one each on the two train splits.
- `high` is rare (1 case on Habitaclia train, 0 elsewhere), so "0 wrong high" is weak evidence of safety.

Not pushed, merged or deployed.

## Baseline vs final

top-n are counts. "wrong high" counts any returned candidate marked `high` that is not the true building.

| split | build | top-1 | top-3 | top-5 | top-10 | MRR | wrong high | unrecorded lookups refused |
|---|---|---|---|---|---|---|---|---|
| Habitaclia train (136) | baseline | 68 | 95 | 106 | 111 | 0.6137 | 1 (at rank 3) | 14 Overpass |
| | final | 76 | 103 | 112 | 116 | 0.6662 | 0 | 14 Overpass |
| pisos train (71) | baseline | 26 | 35 | 38 | 41 | 0.4368 | 1 (at rank 3) | 0 |
| | final | 29 | 38 | 40 | 41 | 0.4684 | 0 | 0 |
| Habitaclia holdout (59) | baseline | 28 | 40 | 45 | 46 | 0.5958 | 0 | 3 Overpass |
| | final | 30 | 44 | 46 | 48 | 0.6309 | 0 | 3 Overpass |
| pisos holdout (31) | baseline | 9 | 13 | 16 | 18 | 0.3776 | 0 | 0 |
| | final | 8 | 16 | 16 | 17 | 0.3796 | 0 | 0 |

**"0 refused" was not fully reached.** `overpass-api.de` could not be reached from this machine (broken pipe after 8 s), so
place-name lookups from descriptions cannot be recorded. Both builds lose the same feature on the same cases (the URLs differ only
slightly in bounding box on Habitaclia train), so comparisons are fair, but absolute numbers may differ where Overpass works.

### By category (top-1 / top-3, baseline → final)

| Habitaclia | train | holdout |
|---|---|---|
| second-hand | 34→39 / 46→50 (n=59) | 14→15 / 21→22 (n=26) |
| no-energy | 14→15 / 20→22 (n=31) | 4→4 / 7→8 (n=13) |
| ground | 9→10 / 13→14 (n=17) | 4→5 / 5→6 (n=8) |
| top-floor | 6→7 / 10→10 (n=11) | 4→4 / 4→5 (n=6) |
| placeholder-energy | 5→4 / 6→6 (n=9) | 1→1 / 2→2 (n=3) |
| new-build | 0→1 / 0→1 (n=9) | 1→1 / 1→1 (n=3) |

## R5-0 diagnostic (Habitaclia train, baseline)

- **Retrieval:** Recall@examined 117/136 = **86.0 %** (the true building's unit list was read). 119/136 were reached at all.
- **Ranking:** MRR among examined **0.709**; 68 at rank 1, 109 of 117 in the top 10.
- So 17–19 cases are lost before ranking can help. The final build still examines 117/136: these changes improved ranking, not
  retrieval.
- **New-build 0/9:**
  - 4 cases (one development, C/ Martin Luther King 39): the parcel is not in the Cadastre building layer and has no
    certificate. It is reported as an empty plot under `anomalies` and can never be ranked.
  - 5 cases (4 buildings): the parcel is in the map, 7–61 m from the pin and passes the pre-filter, but has no certificate and
    only 1–5 registered dwellings. With `new_build` the year filter is off and often no year is given, so 100+ parcels compete for
    about 35 unit-list reads, and these sort behind the rest. Only one was examined. Not a radius problem.

## Hypotheses

MRR is on train, each against the previous kept state.

| id | idea | Habitaclia MRR | pisos MRR | better / worse (hab) | refused (hab / pisos) | decision | commit |
|---|---|---|---|---|---|---|---|
| R5-1 | cap `high` when the kWh+CO₂ pair is shared | 0.6137 → 0.6137 | 0.4368 → 0.4368 | 0 / 0 | 14 / 0 | **KEPT** (safety) | `a15b530` |
| R5-2 (H2) | scale letter / year / area points by rarity | 0.6137 → 0.6143 | 0.4368 → 0.4445 | 7 / 8 | 14 / 0 | **KEPT**, marginal | `ffb3691` |
| R5-3 (H17) | pre-filter drops only on two clashes | 0.6143 → 0.6134 | 0.4445 → 0.4445 | 1 / 2 | 10 / 0 | REVERTED | (`a931c03` removes it) |
| R5-4 (H13) | penalty beyond 110 m from the pin | 0.6143 → 0.6440 | 0.4445 → 0.4703 | 18 / 1 | 14 / 0 | **KEPT** | `02f7c1e` |
| R5-5 (H14) | entrance on the listed street near the pin | 0.6440 → 0.6600 | 0.4703 (no street) | 9 / 0 | 14 / 0 | **KEPT** | `be8f78e` |
| R5-6 (H11) | outside the stated barri | 0.6600 → 0.6606 | 0.4703 (no barri) | 1 / 0 | 14 / 0 | **KEPT**, very small | `b2af58e` |
| R5-7a number | "última planta" vs top floor | no change | no change | 0 / 0 | screen | not kept | |
| R5-7a ático | ático listing vs attic floor code | 0.6606 → 0.6643 | 0.4703 → 0.4703 | 1 / 0 | 14 / 0 | **KEPT** (one case) | `a86ab1b` |
| R5-7b | parking / storage in the building | 0.6606 → 0.6602 | no change | 0 / 1 | screen | REVERTED | |
| R5-7c | EN/PR floor offset | 0.6606 → 0.6668 | 0.4703 → 0.4577 | 3 / 0 | screen | REVERTED (pisos) | |
| R5-7d units | flats per floor | no change | no change | 0 / 0 | screen | not kept | |
| R5-7d ground | bajo listing, no home on ground floor | 0.6643 → 0.6662 | 0.4703 → 0.4684 | 2 / 1 | 14 / 0 | **KEPT**, marginal | `8ef78c8` |
| R5-8 | quietness / arterial cues | not measured | | | | SKIPPED | |

"screen" = measured once without recording new lookups; a handful of extra elevation requests were refused.

## Kept commits

`a15b530` (R5-1), `ffb3691` (R5-2), `02f7c1e` (R5-4), `be8f78e` (R5-5), `b2af58e` (R5-6), `a86ab1b` (R5-7a), `8ef78c8` (R5-7d).
`4241b25` + `a931c03` are the R5-3 log and the removal of its code. `cd7511c` is the runner and baseline.

## Departures from the brief, and caveats

1. **R5-1 is wider than specified.** A literal shared exact pair never occurred. Both wrong `high`s came from whole-number
   listing figures (171/36, 176/37) where another flat's certificate fell within ±0.05 and the true one missed by 0.07–0.3.
   The guard compares at the listing's precision (under one unit for whole numbers).
2. **A mistake, fixed:** commit `4241b25` said H17 was reverted but still contained it. The first H13 screen ran on top of it;
   those numbers were thrown away and H13 was measured again on the clean base.
3. **Thresholds were chosen on train.** H13 (110 m, −25) and H14 (σ 60 m, +8) came from several variants. All H13 penalty
   variants and most H14 ones beat the previous state, so the direction is robust; the exact values are not.
4. **pisos cannot test everything.** H14 and H11 never run on it. Its synthetic pins (85–110 m off) mean the H13 free zone of
   110 m never penalises a true pisos building.
5. **Barri input.** It is a new optional `neighbourhood` field. The benchmark fills it from the Habitaclia case `note`
   (`factsOf`); fixtures are unchanged. A caller who does not pass it gets no barri effect.
6. **Cost:** with a named street, H14 spends one of the request budget on a Cadastre address lookup, ahead of unit lists.
7. **Runner:** numbers come from `runs/r5-bench.mjs` (same `findListing` call as `benchmark.js`, sharded over processes).
8. **Noise-level keeps** (R5-2, R5-6, R5-7a, R5-7d) pass the keep rule but add code for one or two cases each. Dropping them
   would be a reasonable call; R5-4 and R5-5 carry nearly all of the train gain. They were not tested separately on holdout.

## Before deploying

- Run `npm run smoke` and one live query with Overpass reachable.
- `public-data/barris.json.gz` (20 KB, Open Data BCN, CC BY 4.0) ships with the Worker assets and the Docker image; add the
  attribution to the README. `npm run build:worker` succeeds; the Worker itself was not run.
- `neighbourhood` helps only if the calling model passes it; the MCP tool description asks for it.
