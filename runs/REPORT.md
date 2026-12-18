# Hill climb on real listings: report

## Bottom line

**The train gain did not hold on holdout.** Top-1 rose from 16 to 26 of 71 on train and fell from 7 to 6 of 31 on holdout.
On 31 cases one case is 3 points, so read holdout as "no measurable change", not as a small loss.
The only thing that carried over is that no wrong answer is labelled `high` any more.

**Recommendation (your call; nothing has been removed yet):**

| change | recommendation | why |
|---|---|---|
| fitted weights + `--rank logodds` (004, 009) | **do not deploy** | they are the bulk of the train gain and none of it showed on holdout |
| `rounded` energy level (007) | **drop, or refit on more data first** | with default settings, train top-1 is 14 against a baseline of 16 |
| `high` only on an exact match (008) | keep | enforces your rule; wrong `high` 2→0 on train, 1→0 on holdout |
| harness: replay cache, ground-truth confirmation, split, fill-on-demand index | keep | no effect on ranking in production |

**Merging this branch as it stands changes default behaviour** (007 and 008 are on by default). On train the defaults score
top-1 14, top-3 27, MRR 0.3075 (baseline 16 / 25 / 0.3172). I suggest dropping 007 before merging.

## Results

"Final" = the last commit with the fitted weights (`LR_TABLE_FILE=runs/lr.fitted.json --rank logodds`). Baseline = commit
`c8cabbe` (harness in place, ranking untouched).

| | n | top-1 | top-3 | top-5 | MRR | `high` answers, wrong |
|---|---|---|---|---|---|---|
| train baseline | 71 | 16 | 25 | 30 | 0.317 | 3, **2 wrong** |
| train final | 71 | 26 | 30 | 31 | 0.412 | 0 |
| train, final code with default settings | 71 | 14 | 27 | 31 | 0.308 | 0 |
| holdout baseline | 31 | 7 | 11 | 13 | 0.307 | 2, **1 wrong** |
| holdout final | 31 | 6 | 11 | 14 | 0.301 | 0 |

Per category (top-1 / top-3 / n):

| category | train baseline | train final | holdout baseline | holdout final |
|---|---|---|---|---|
| second-hand | 11/15/30 | 17/20/30 | 5/6/13 | 4/6/13 |
| no-energy | 4/7/24 | 6/6/24 | 2/4/10 | 2/3/10 |
| ground | 1/3/12 | 3/4/12 | 0/1/5 | 0/1/5 |
| top-floor | 0/0/2 | 0/0/2 | – | – |
| placeholder-energy | 0/0/2 | 0/0/2 | 0/0/1 | 0/0/1 |
| new-build | 0/0/1 | 0/0/1 | 0/0/1 | 0/0/1 |
| undivided | – | – | 0/0/1 | 0/1/1 |

Holdout was run once for the baseline and once for the final configuration. The default-settings variant was **not** run on
holdout, so the recommendation about 007 rests on train alone.

## What each kept change contributed (train)

| # | change | top-1 | top-3 | MRR |
|---|---|---|---|---|
| 004 | fitted weights, ranked by evidence | +6 | +3 | +0.051 |
| 007 | `rounded` energy level (under the fitted ranking) | +2 | 0 | +0.017 |
| 008 | `high` only on exact match | 0 | 0 | 0 (wrong `high` 1→0) |
| 009 | refit including `rounded` | +2 | +2 | +0.027 |

The warning signs were visible before holdout: the fitter's own 5-fold held-out MRR was 0.322 (004) and 0.316 (009) against
0.302 and 0.311 for default weights, while the in-sample figures were 0.369 and 0.412. The brief's rule ("trust it if k-fold
beats the defaults") passed by margins that were too small to mean anything. A better rule would ask for a margin well above
the noise, or keep a change only if it helps in cross-validation by at least two cases.

All 14 iterations are in [LOG.md](LOG.md). The climb stopped after five consecutive iterations (010–014) without a kept change.

## Remaining misses (train, final configuration: 45 of 71 not first)

| cause | n | fixable from public data? |
|---|---|---|
| examined and outscored | 19 | partly. Often the listing gives too little (21 of the 45 have no energy figures), or the true building's certificates contradict the listing |
| certificates found but unit list never read (38-per-search cap) | 19 | technically yes. Reading all of them (tried three times: 001, 005, 010) did not improve MRR: they were also outscored |
| parcel not in the Cadastre building map | 3 | unlikely (no building registered at that parcel) |
| filed by the Cadastre as office / retail / industrial | 3 | only as anomalies; or the listing's address is wrong |
| plot still without a building (new-build) | 1 | listed under anomalies; cannot be ranked |

Of the 42 train cases with energy figures, the true building shows a clear kWh or CO₂ mismatch in 16. Either the portal's
figures are wrong or that flat's certificate is not in the register. Ranking cannot repair that.

## Open questions

**Does ICAEN `metres_cadastre` track built or usable area?** Usable, or something below it. Over 4,273 certificate–unit pairs
(all candidates of the train cases) certificate area / Cadastre unit built m² has median **0.82** (quartiles 0.76–0.88).
`areaPoints` is right to treat it as usable. Its "fits" band for built-only listings (0.88–1.03) looks high against that
ratio, but moving it to 0.80–0.98 changed nothing measurable (006). The portal's "built" m² is not the Cadastre's, so 0.82 is
not directly the ratio to use.

**How far is the true building from the pin?** This benchmark cannot say. Every pin is synthetic (truth moved 85–110 m); the
measured footprint distances (min 72, median 97, max 131 m) only reproduce that. Distance stays neutral: the fitter was run
with `--fix dist`, because it would otherwise learn the offset. To answer this, record real portal pins on listings whose
address is known.

**Is `--rank logodds` better than the points score?** Not shown. With default weights it was slightly worse on train (003).
With fitted weights it was much better on train and no better on holdout.

**Are the anomaly kinds catching new-build and undivided cases?** Too few cases to tell. The train new-build appears under
`no_building`; the holdout new-build appears neither in the ranking nor in anomalies; the one undivided case is in holdout
and reached rank 3 through the ranking. More such listings are needed.

## The benchmark

- **Source:** pisos.com only (113 listings), plus the 5 already in the file. yaencontre answered 403 and was not used;
  Fotocasa withholds house numbers. Within 300 page loads, one request per 5.5 s, robots.txt respected. Idealista not scraped.
  Raw pages (which held agents' names and phones) were deleted after extraction.
- **Resolved:** 102 of 118 to a Cadastre parcel: 71 train, 31 holdout. 59 neighbourhoods, 10 districts, buildings from the
  1870s to the 2020s.
- **Thin spots:** top-floor 2, new-build 2, a build year printed on only 7 listings. `listedDate` is the advert's "updated"
  date. Addresses are as the agency typed them; the Cadastre confirms they exist, not that the flat is there.
- **Split:** 70/30, stratified by category, ordered by id hash, listings of one parcel kept together.

Not resolved (the Cadastre did not confirm the street and number):

- Carrer d'En Mònec 23, Barcelona (`pisos-31735763418_524865`)
- Carrer dels Cecs de Sant Cugat 12, Barcelona (`pisos-51714266539_500120`)
- Carrer del Llevant 1, Barcelona (`pisos-65085277158_100500`)
- Calle de València 289, Barcelona (`pisos-67578659810_101300`)
- Carrer del Vallès 1, Barcelona (`pisos-68333684484_104700`)
- Carrer de Vila real 113, Barcelona (`pisos-68339015290_522323`)
- Carrer del Vallès 2, Barcelona (`pisos-68411069295_104700`)
- Calle del Moianès 12, Barcelona (`pisos-68428054308_101300`)
- Riera de Marcel·lí 2, Barcelona (`pisos-6909533971_109700`)
- Via Augusta 425, Barcelona (`pisos-69183828338_534641`)
- Calle Dels Agullers 15, Barcelona (`pisos-69207225193_101300`)
- Calle José Garrido Gámez 20, Barcelona (`pisos-69220072487_994285`)
- Calle de La Travessia 1, Barcelona (`pisos-69237413204_101300`)
- Plaça Catalana 2, Barcelona (`pisos-69265510379_500120`)
- Carrer de Manila 52, Barcelona (`pisos-70031662811_100500`)
- Carrer d'Amílcar 215, Barcelona (`pisos-70086784508_500120`)

## Where this departs from the brief

1. **Unit index filled on demand, not by a bulk `index:units` crawl.** Lookups took 1.4–2.9 s each, so the 16,611 parcels
   around the cases meant 10–18 hours. `PREINDEX_FILL_UNITS=1` fetches a list when first asked, at most one new request per
   400 ms, and writes it in the index format. A short bulk crawl ran first and was stopped.
2. **`--from-listings` changed before the baseline:** a parcel is accepted only if the Cadastre confirms the street and number,
   instead of taking whatever is at the geocoded point.
3. **Each benchmark case starts with an empty memory cache**, so a result no longer depends on which cases ran before it.
4. **Two existing test expectations changed on purpose:** a 29.5 vs 30 CO₂ figure is now `rounded` (was `close`), and a unique
   near-match pair is no longer `high`. The second also changes value-only and street searches, not just radius searches.
5. **`lr.fitted.json` is in `runs/`, not at the root**, because it did not win on holdout.
6. `fit:lr` gained `--fix <prefixes>`.

## Reproduce

```bash
npm ci && npm test
npm run index:cadastre -- --out index-out
export HTTP_CACHE_DIR=http-cache PREINDEX_DIR=index-out PREINDEX_FILL_UNITS=1
node dist/scripts/benchmark.js fixtures/benchmark.train.json                                      # default settings
LR_TABLE_FILE=runs/lr.fitted.json node dist/scripts/benchmark.js fixtures/benchmark.train.json --rank logodds
```

The first pass is live and takes a while; later passes replay from disk, offline (`HTTP_CACHE_OFFLINE=1`), and two of them
give byte-identical output. The caches are not committed, so a fresh clone sees today's registers, not those of 2026-12-18.

---

# Round 2: structural changes only, from a clean base

## Bottom line

**One change was kept, and it moved train and holdout in the same direction.** The gain is small, and on 31 holdout cases it
is not statistically established.

| set | | n | top-1 | top-3 | top-5 | MRR | wrong `high` |
|---|---|---|---|---|---|---|---|
| train | clean base `d35bc1b` | 71 | 16 | 25 | 30 | 0.313 | 0 |
| train | final | 71 | 18 | 29 | 32 | 0.338 | 0 |
| holdout | clean base `d35bc1b` | 31 | 7 | 11 | 13 | 0.307 | 0 |
| holdout | final | 31 | 8 | 12 | 15 | 0.340 | 0 |

All four rows: default settings, `benchmark.js` without `--dump` (top 10), the way Round 1 ran holdout. The iteration table in
[LOG.md](LOG.md) uses `--dump` runs, which keep 30 candidates, so its train MRR is slightly higher (0.317 → 0.343). Neither
build gave any `high` answer, so "0 wrong" holds because nothing was claimed.

**Holdout is not fresh.** It was already run once in Round 1 (baseline and final). In Round 2 it was not read or run until the
iterations were over, then run once per build.

| category (top-1 / top-3 / n) | train base | train final | holdout base | holdout final |
|---|---|---|---|---|
| second-hand | 11/15/30 | 11/18/30 | 5/6/13 | 5/6/13 |
| no-energy | 4/7/24 | 6/7/24 | 2/4/10 | 3/5/10 |
| ground | 1/3/12 | 1/4/12 | 0/1/5 | 0/1/5 |
| top-floor | 0/0/2 | 0/0/2 | – | – |
| placeholder-energy | 0/0/2 | 0/0/2 | 0/0/1 | 0/0/1 |
| new-build | 0/0/1 | 0/0/1 | 0/0/1 | 0/0/1 |
| undivided | – | – | 0/0/1 | 0/0/1 |

## The clean base

Removed: `runs/lr.fitted.json` and the `rounded` energy level (78e3d0c). Kept: harness, caches and the exact-match-only `high`
rule. The base reproduces the Round 1 baseline numbers exactly. The Round 1 command that uses `lr.fitted.json` now needs the
file from git history.

## Kept

**A flat on the claimed floor with exactly the listed built m² (±1 m²) scores +10** (`EXACT_M2_POINTS`, on top of the existing
±12 % band). Mechanism: agencies often copy the built area from the Cadastre, so an exact figure identifies far better than a
near one. The 10 was checked against 3, 6, 15 and 25: all raised train MRR. With the value chosen by 5-fold cross-validation,
held-out MRR was 0.325 against 0.317 and top-3 29 against 25, but top-1 15 against 16. The direction is supported; the size is
not.

On holdout, five ranks changed: 7→1, 7→2 and 5→4 better; 2→3 and 3→4 worse. Most of the MRR gain is the single 7→1 case.

## Reverted

| # | idea | why it was not kept |
|---|---|---|
| 001, 007 | do not count other flats' certificates against a building | MRR down both times |
| 002 | do not let those certificates push a parcel to the back of the 38-read queue | MRR down slightly |
| 004 | keep mixed-use parcels that have registered dwellings | one case, rank 15→14: noise |
| 005 | read attic levels (`+1`) as ático | MRR down slightly |
| 006 | match "bajo" against flats coded EN / PR | top-3 and MRR down |
| 008 | bonus when the listed usable area equals the certificate's | top-1, top-3 and MRR down |

The climb stopped after 004–008, five iterations without a kept change (8 of the 15 allowed).

## What the four failure modes turned out to be (train)

- **Examined and outscored.** True buildings are often penalised by certificates of other flats, some below zero. Removing the
  penalty alone did not help the ranking (001, 007).
- **38-parcel cap.** Many of these true buildings have no certificate, or only other flats' certificates, so there is little to
  rank them by before the unit list is read. Changing the queue order did not help (002). The cap comes from the Worker's
  subrequest limit.
- **Energy contradictions.** In most cases inspected, no certificate matching the listing's figures is registered on the true
  parcel. Scoring cannot recover that.
- **Non-residential parcels.** Of the seven true buildings that never became candidates: three parcels have no building on the
  map, two are industrial or retail with no flats, one is office-coded with four residential units and 0 dwellings on the map
  (still missed), and one is the new-build plot.

## Known gap left open

`analyseParcel` does not read the Cadastre's `+1` / `+2` attic levels as ático or as the floor above the last numbered one
(`floorCode` returns the raw string). It is a real parsing fault, reverted only because fixing it did not improve train (005).
It is worth fixing with a unit test if you accept a change on correctness grounds rather than benchmark gain.

## Next

More ground truth would help more than more tuning: with 31 holdout cases, one case is 3 points.

---

# Round 3: signals from the listing text and from contradictions

## Bottom line

**The gain held in direction, not in size.** Train top-1 went from 18 to 26 of 71. Holdout went from 8 to 9 of 31. On holdout
three listings ranked better and two ranked one place worse, which is too few to establish anything statistically.

| set | | n | top-1 | top-3 | top-5 | MRR | wrong `high` |
|---|---|---|---|---|---|---|---|
| train | base `227b206` | 71 | 18 | 29 | 32 | 0.338 | 0 |
| train | final `308df95` | 71 | 26 | 35 | 38 | 0.437 | 0 |
| holdout | base `227b206` | 31 | 8 | 12 | 15 | 0.340 | 0 |
| holdout | final `308df95` | 31 | 9 | 13 | 16 | 0.378 | 0 |

All four rows: default settings, `benchmark.js` without `--dump` (top 10). No build gave any `high` answer.

**Holdout is not fresh.** It was run in Rounds 1 and 2. In Round 3 it was not read or run until the iterations were over, then
run once per build (live, so that unit lists neither build had cached could be read). The base reproduces Round 2's final.

| category (top-1 / top-3 / n) | train base | train final | holdout base | holdout final |
|---|---|---|---|---|
| second-hand | 11/18/30 | 13/20/30 | 5/6/13 | 5/7/13 |
| no-energy | 6/7/24 | 9/10/24 | 3/5/10 | 4/5/10 |
| ground | 1/4/12 | 4/5/12 | 0/1/5 | 0/1/5 |
| top-floor | 0/0/2 | 0/0/2 | – | – |
| placeholder-energy | 0/0/2 | 0/0/2 | 0/0/1 | 0/0/1 |
| new-build | 0/0/1 | 0/0/1 | 0/0/1 | 0/0/1 |
| undivided | – | – | 0/0/1 | 0/0/1 |

## Kept (7)

| # | mechanism | train top-1 / top-3 / MRR | how much to trust it |
|---|---|---|---|
| 001 | the description names the street the candidate stands on (+40) | +3 / +4 / +0.051 | the largest and best supported: many listings, CV held-out MRR 0.382 against 0.338 |
| 002 | …and gives its house number (+40 more) | +1 / +1 / +0.012 | sound mechanism, one case, value not tuned |
| 003 | no floor listed: a flat with exactly the listed built m² (+10) | +1 / 0 / +0.007 | one case |
| 005 | no certificate nearby agrees with the listing's figures: mismatches cost nothing | +1 / 0 / +0.009 | sound mechanism, one case |
| 007 | no penalty under 1 unit from a whole-number figure | +1 / 0 / +0.007 | sound mechanism, one case |
| 012 | street written after "situado en" without a street word | +1 / +1 / +0.012 | one case, from one advertiser's standard wording |
| 014 | an impossible CO₂ figure is ignored and reported | 0 / 0 / +0.0004 | no measurable gain; kept because the figure cannot be real |

Reverted (8): joint certificate-unit m² (004), attic levels (006), other-floor certificates floored (008), parking (009),
certificate area equal to listed m² (010), elevator against height (011), swapping reversed energy figures (013), a bonus for
fresh certificates (015). Details in [LOG.md](LOG.md).

## Honest assessment

- **Train overstates the gain.** MRR rose 0.099 on train and 0.038 on holdout. Every change was chosen by looking at train
  misses, and five kept changes each rest on a single case.
- **Which changes carried over is unknown.** Holdout was not broken down by change, to avoid tuning against it.
- **The street signal depends on how agencies write.** The benchmark reads mostly one portal (pisos.com). It should carry to any listing
  that names its street, but a street named for another reason and not caught by the "near" and "office" wording would now add
  40 points, enough to outweigh most other clues. It never raises confidence.
- **The benchmark's pins are synthetic** (truth moved 85–110 m), so results with real portal pins may differ.

## Known gaps

- "Gran Via …" written without "calle" or "carrer" before it is not recognised.
- The street signal works in radius searches only.
- A street-named parcel with no certificate is not moved up the 38-read queue (its street is unknown until it is read).
- The `+1` / `+2` attic parsing gap from Round 2 remains (retested, still no train gain).

## Next

More ground truth, especially listings never used for any decision. After three rounds the 31 holdout cases have been run three
times, and one case is still 3 points.
