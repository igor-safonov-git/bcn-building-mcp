# Round 7 hill-climb log (branch `hillclimb-r7`)

Baseline commit: `83e7a96` (Round 6 merged, PR #5). Goal: top-3 of 90 % on Habitaclia and Idealista with no loss on pisos.com.

## Setup

- Replay cache: `~/Code/bcn-http-cache`, built from nothing on 2026-12-19 (the Round 5/6 cache was not on this machine).
- Runner: `sh runs/r7-eval.sh <label> <base-label>` runs the three train splits and prints the cases that moved.
  `runs/r7-bench.mjs` is the Round 5 runner plus distance, reasons and a rank by address per candidate.
- Idealista was an untouched holdout in Round 6. Its 47 cases were split 33 train / 14 holdout (`split.js`, by building).
- The three columns of the experiment table are top-3 on the train splits: Habitaclia 136, Idealista 33, pisos.com 71.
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
| R7-16 | Failed unit-list reads depress the numbers. | live refill once the Cadastre answered, no code change | 118 | 29 | 39 | measurement: 233 refused lookups filled, no rank changed |
| R7-17 | The empty-plot lookup runs last and finds the budget spent. | three requests held for it on new-build listings; an unsupported plot starts at 5 points, not 10 | 118 | 30 | 39 | kept. The hold alone put seven plots at 10 points above a true building at 9.6 |
| R7-13b | R7-13 measured live. | no year drop, year miss −20 | 118 | 30 | 39 | reverted: top-1 98 → 99, top-10 129 → 128, no top-3 change |
| R7-18 | A gradient-boosted ranker beats the hand score. | LightGBM LambdaRank, 79 features, 338 cases of four portals, 5-fold by case, 3 seeds | | | | not adopted: top-3 273 → 275.0, top-1 226 → 233.3. Trained on Habitaclia and pisos.com and tested on the other two portals: 114.7 against 116 |
| R7-19 | A facade photo picks the building. | vision subagents label 1,548 photos of 204 listings; blind match of 39 exterior photos against Cadastre facades of the top 5 | | | | not adopted: see "Photos" below |
| R7-20 | Neighbours within a few metres of an exact pin are told apart by the door. | exact pin, not a new-build: up to +150 by the distance to the entrance on the listed street (σ 8 m) | 118 | 30 | 39 | kept: unseen Idealista top-1 52 → 56, top-3 67 → 68 |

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

## Data that arrived during the round

- PR #6 added a Fotocasa benchmark: 120 verified buildings, 84 train and 36 holdout. Fotocasa shows the address with a
  coordinate accuracy flag; accuracy 1 is treated as an exact pin (74 of 84 train cases).
- PR #7 expanded Idealista from 47 to 125 buildings with its own 88 / 37 split. The split used for tuning in this round is
  kept as `fixtures/idealista.r7-train.json` (33) and `idealista.r7-holdout.json` (14). The 78 added cases are
  `fixtures/idealista.r7-unseen.json`: no decision before R7-20 saw them.

## Result (strict rank; top-3 in brackets is by address)

| set | cases | build | top-1 | top-3 | top-5 | top-10 | MRR | wrong high |
|---|---|---|---|---|---|---|---|---|
| Habitaclia train (tuned on) | 136 | baseline `83e7a96` | 76 | 103 (75.7 %) | 110 | 116 | 0.6645 | 0 |
| | | final | 98 | 118 (86.8 %; 120) | 125 | 129 | 0.8017 | 0 |
| Idealista, Round 7 train (tuned on) | 33 | baseline | 11 | 17 (51.5 %) | 21 | 25 | 0.4542 | 0 |
| | | final | 25 | 30 (90.9 %) | 31 | 33 | 0.8306 | 0 |
| pisos.com train (tuned on) | 71 | baseline | 29 | 37 (52.1 %) | 40 | 41 | 0.4670 | 0 |
| | | final | 31 | 39 (54.9 %) | 41 | 43 | 0.4987 | 0 |
| Idealista, 78 cases added by PR #7 | 78 | baseline | | 48 (61.5 %) | | | | 1 |
| | | before R7-20 | 52 | 67 (85.9 %) | 70 | 70 | 0.7611 | 1 |
| | | final | 56 | 68 (87.2 %) | 70 | 70 | 0.7964 | 0 |
| Idealista, Round 7 holdout | 14 | before R7-20 | 7 | 7 | 10 | 10 | 0.5536 | 0 |
| | | final | 8 | 8 | 10 | 10 | 0.6071 | 0 |
| Fotocasa train | 84 | baseline | 34 | 48 (57.1 %) | 57 | | 0.5228 | 0 |
| | | before R7-20 | 65 | 79 (94.0 %) | 80 | 82 | 0.8515 | 0 |
| | | final | 66 | 79 (94.0 %) | 80 | 82 | 0.8595 | 0 |

Paired bootstrap, 10,000 resamples, change in top-3 share from the baseline:

- Fotocasa train, before R7-20: +36.9 points (95 % interval 27.4 to 47.6), 44 better and 2 worse.
- Idealista unseen 78, before R7-20: +24.4 points (14.1 to 34.6), 31 better and 6 worse.
- Habitaclia train: +11.0 points (5.9 to 16.9). pisos.com train: +2.8 points (0.0 to 7.0).

**The target of 90 % top-3 is not reached.** Habitaclia stands at 86.8 % on the set it was tuned on. Idealista stands at
87.2 % on the 78 added cases and at 8 of 14 on the Round 7 holdout; the 90.9 % on the 33 tuned cases was optimistic.
Fotocasa, which no decision before R7-20 saw, is at 94.0 %. pisos.com did not degrade.

What each number can be trusted for:

- The Fotocasa and unseen-Idealista rows marked "before R7-20" are out of sample. R7-20 was chosen with those sets in view,
  so the "final" rows of those two are not.
- Not run for any build: `habitaclia.holdout` (59), `benchmark.holdout` (31), `fotocasa.holdout` (36) and the 23 never-seen
  cases of the new `idealista.holdout`. They are the clean test left for the next round.

## Why Idealista stops short

On the 78 added cases, before R7-20, top-3 by the distance from the "exact" pin to the true building:

| pin to building | top-3 |
|---|---|
| under 30 m | 62 of 64 |
| 30 to 60 m | 3 of 10 |
| over 60 m | 2 of 4 |

Idealista's exact-address pin is 30 m or more from the building for 14 of 78 listings. Seven softer exact-pin curves
(peak 80 to 200, width 12 to 20 m, with and without a wide tail) all scored the same or lower on both Idealista sets, so the
current shape stays. Those listings show the house number, which the benchmark does not give the tool.

## Top-1

In 47 of 338 cached cases the true building is second or third, and in 33 of those the leader is in the same block. The
leader most often has a certificate of a similar flat (unit size matches in 14, issued for a sale in 12, same letter in 11)
that the true building lacks. R7-20 addresses the adjacent-door part. A discount for look-alike certificates is not tried.

## Photos (R7-19)

Listing photos exist in the Idealista and Fotocasa fixtures, not in the Habitaclia ones.

- Coverage: 33 of 204 listings (16 %) show the facade of their own building, 9 of them as renders. 6 more show only the
  entrance. 81 (40 %) have a view from the flat. Labels are one model's judgment and were not audited.
- Blind match of the 39 exterior photos against the Cadastre facades of the tool's top 5, candidates shuffled: 13 right,
  10 wrong, 16 "none". High-confidence picks 7 of 7, medium 2 of 7, low 4 of 9.
- The tool already ranked the true building first in 27 of the 39, including all 7 high-confidence matches. Overriding the
  tool with every pick gives 24.
- The Cadastre has no facade photo for 36 of the 195 candidates. One of nine renders was matched.
- One listing of 39 had a legible house number on the photo, and it was the true one.

A facade match is a confirmation signal for about 3 % of listings, not a way to find the building.
Files: `runs/ml/photos.py`, `runs/ml/photo-*.json`; images in `~/Code/bcn-photos/` (not in the repository).

## The Cadastre limit, afterwards

The block lasted from about 00:45 to 05:55, including an hour with no request at all. Since then: one process at one request
per 1.8 s for two hours, then two processes for an hour, with no refusal. Every answer is kept in the replay cache
(`~/Code/bcn-http-cache`, about 14,800 answers), so a rerun of the same build asks nothing.

## Next

1. Run the four untouched holdouts for the baseline and the final build (`runs/r7-holdout.sh`, with the new fixtures added).
2. Decide whether the tool may be given the house number when the portal shows it. It is the direct fix for the
   Idealista listings whose pin is 30 m or more off.
3. Discount a certificate that matches on letter and area only when the listing has no kWh or CO₂ figure.
4. Habitaclia: 4 of the 18 misses are true buildings whose unit list was never read; a better choice of the 38 parcels read
   is the remaining lever there.
