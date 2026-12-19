# Round 7 hill-climb log (branch `hillclimb-r7`)

Baseline commit: `83e7a96` (Round 6 merged, PR #5). Goal: top-3 of 90 % on Habitaclia and Idealista with no loss on pisos.com.

## Setup

- Replay cache: `~/Code/bcn-http-cache`, built from nothing on 2026-12-19 (the Round 5/6 cache was not on this machine).
- Runner: `sh runs/r7-eval.sh <label> <base-label>` runs the three train splits and prints the cases that moved.
  `runs/r7-bench.mjs` is the Round 5 runner plus distance, reasons and a rank by address per candidate.
- Idealista was an untouched holdout in Round 6. It is now split 33 train / 14 holdout (`split.js`, by building).
- Every number below is top-3 on the train splits: Habitaclia 136, Idealista 33, pisos.com 71.
- `rank by address`: two Habitaclia train cases name a truth parcel next to the parcel that carries the listing's own energy
  certificate at the same house number. The strict rank counts them as misses. The runner reports both.

### The Cadastre's hourly limit

The first fill ran seven processes, each at 2.5 Cadastre requests a second, and made about 7,100 requests in 26 minutes.
The Cadastre then answered `HTTP 403 Peticion denegada. Ha superado el limite de peticiones por hora` for every request.
Consequences:

- From R7-3 on, a unit list missing from the cache counts as a failed lookup. About 290 lookups are affected
  (Idealista 136, Habitaclia 70, pisos.com 81). Both sides of each comparison ran under the same condition.
- A change that reads other parcels than the ones cached cannot be measured. R7-13 is parked for that reason.
- The runner no longer contacts the Cadastre unless asked (`live`), then with one process at one request per 1.8 s, and it
  stops at the first 403.

## Experiments

| id | hypothesis | change | Habitaclia | Idealista | pisos.com | verdict |
|---|---|---|---|---|---|---|
| R7-0 | baseline | | 103 | 17 | 37 | |
| R7-1 | The portal says how it placed the pin. An exact pin makes the nearest building likeliest. | `pinKind` fact; up to +120 near an exact pin | 105 | 25 | 37 | kept |
| R7-2 | An undivided building cannot earn the floor and size points the others earn. | +15 in their place | 107 | 27 | 37 | kept |
| R7-3 | An exact pin stands at the door, not at the footprint centre, and the parcels at it must be read. | distance to the footprint box, +200 (σ 12 m); parcels within 45 m read first and never pre-filtered | 107 | 29 | 37 | kept |
| R7-4 | A development sold on plan stands on a plot with no building, which was never ranked. | empty plots are candidates for a new-build listing | 111 | 29 | 37 | kept |
| R7-5 | Habitaclia moves the pin 20–100 m, so the building is neither at the pin nor far from it. | ring-shaped prior for a jittered pin | 114 | 29 | 37 | kept |
| R7-6 | A certificate registered shortly before the listing is likelier on the true building. | recency +12 / +6 instead of +4 / +2 | 115 | 29 | 37 | reverted: pisos.com top-1 29 → 28, MRR −0.008 |
| R7-x | The existing signals are weighted badly. | listwise fit of 32 reason weights, 8-fold cross-validation, offline | 115 out of sample | | | not applied |
| R7-7 | Descriptions state the build year when the year field is empty (10 of 136). | `yearFromText` | 114 | 29 | 37 | reverted: no top-3 change; see R7-13 |
| R7-8 | Unread parcels hold 4 of 130 true buildings but took 28 top-3 places, and cannot lose points. | −10 for a candidate whose unit list was not read | 115 | 29 | 38 | kept |
| R7-9 | Listings count real storeys. 10 of 109 true buildings lost 15 points for a floor one above the Cadastre's top number. | the floor is looked for up to as many levels lower as the building has ground / entresuelo / principal levels | 116 | 29 | 38 | kept |
| R7-10 | A certificate of another flat says nothing about its building. | usable-area mismatch 0 instead of −10 | 116 | 29 | 39 | kept: top-1 pisos.com 29 → 31, Idealista 23 → 24 |
| R7-11 | Listings copy the year from the Cadastre: 79 of 86 Habitaclia train years are exact. | exact year +20 instead of +10 | 117 | 29 | 39 | kept: Habitaclia top-1 89 → 94 |
| R7-12 | Same, larger step. | exact year +30 | 118 | 29 | 39 | kept: Habitaclia top-1 94 → 98 |
| R7-13 | 6 of 86 true buildings are more than 5 years from the listed year and are dropped before any check. | no year drop (such parcels are read last), year miss −20 | 118 offline | 29 | 39 | parked: 613 Cadastre lookups refused |
| R7-14 | The jittered-pin prior can be tuned further (an offline grid said 121). | near-pin penalty 30 points within 25 m | 120 | 29 | 39 | reverted: Habitaclia top-1 98 → 97, MRR −0.003, 5 better and 4 worse. A prior shaped by the measured distance ratios scores 116 under 8-fold cross-validation |
| R7-15 | A built-area mismatch on a certificate is as uninformative as the usable-area one. | built-area mismatch 0 instead of −10 | 118 | 29 | 39 | reverted: Habitaclia top-1 98 → 96, 3 better and 4 worse |

Offline tools used to choose what to run: `r7-sim.mjs` and `r7-sim-jitter.mjs` (pin curves), `r7-signals.mjs` (how often each
reason sits on the true building and on the wrong ones), `r7-whatif.mjs` (one weight at a time), `r7-fit.mjs` (cross-validated
fit). Each kept change was then measured with the real runner.

## What the data showed

- Pin error by portal, train: Idealista median 8 m (26 of 33 true buildings are the nearest one), Habitaclia median 49 m
  (10th–90th percentile 26–93 m, 7 of 131 within 20 m), pisos.com cases 85–110 m by construction.
  Habitaclia writes a moved pin with 11 or more decimals and leaves a new development's pin at the address with 6–7.
- The listed year equals the Cadastre year in 79 of 86 Habitaclia train cases, 8 of 12 Idealista, 7 of 8 pisos.com.
- A usable-area mismatch on a certificate is as common on the true building as on the others (ratio 1.07).
- Reweighting the existing reasons gains one case out of sample. The remaining misses lack information, not weights.

## Train result (strict rank; in brackets by address)

| split | build | top-1 | top-3 | top-5 | top-10 | MRR | wrong high |
|---|---|---|---|---|---|---|---|
| Habitaclia train (136) | baseline | 76 | 103 | 110 | 116 | 0.6645 | 0 |
| | R7-12 | 98 | 118 (120) | 125 | 129 | 0.8017 | 0 |
| Idealista train (33) | baseline | 11 | 17 | 21 | 25 | 0.4542 | 0 |
| | R7-12 | 24 | 29 | 30 | 32 | 0.8003 | 0 |
| pisos.com train (71) | baseline | 29 | 37 | 40 | 41 | 0.4670 | 0 |
| | R7-12 | 31 | 39 | 41 | 43 | 0.4987 | 0 |

Paired bootstrap, 10,000 resamples, top-3 share of the final build: Habitaclia 86.8 % (95 % interval 80.9–91.9),
Idealista 87.9 % (75.8–97.0), pisos.com 54.9 % (43.7–66.2). Cases that moved, baseline to R7-12: Habitaclia 42 better and
3 worse, Idealista 20 and 2, pisos.com 7 and 0.

These are train numbers. Thresholds and weights were chosen on these cases.

## Status at 04:50 on 2026-12-19: target not reached

Habitaclia train 118 of 136 (86.8 %, 120 by address) and Idealista train 29 of 33 (87.9 %). The target is 123 and 30.
pisos.com train went from 37 to 39 of 71, top-1 from 29 to 31.

The Cadastre has refused every request since about 00:45, including after 65 minutes without a single request from this
machine. What that leaves undone:

- The holdout splits were not run for either build. Their unit lists are not in the cache.
- The train numbers of the final build contain about 290 failed unit-list reads. `idealista-113333600` is one: its building
  is found at the pin and its unit list fails.
- R7-13 (no year drop) and the plot-hold change (requests set aside for the empty-plot lookup of a new-build listing, for
  `idealista-111678734`) are written and unmeasured.

To resume once the Cadastre answers:

1. `sh runs/r7-eval.sh 016-live 012-year30 live` fills the missing unit lists at one request per 1.8 s.
2. Measure the plot-hold change, then R7-13, each with `live`.
3. `sh runs/r7-holdout.sh base live`, then `sh runs/r7-holdout.sh final live`, then `node runs/r7-boot.mjs` on each pair.

Remaining Habitaclia train misses, 18: four truths never read (two of them more than 130 m from the pin), six at rank 4,
one at rank 5, seven deeper. Two of the 18 are the same address as the leader on the neighbouring parcel. In
`habitaclia-i58991000002630` the leader holds a certificate with the listing's kWh, letter and usable area, so the labelled
truth is doubtful.
