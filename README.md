# bcn-building-mcp

A remote MCP server (Claude connector) that screens buildings in Barcelona and the rest of Catalonia, by address or cadastral reference, before you buy.

## What it does

| Tool | What you get |
|---|---|
| `screen_building` | Build year (Cadastre wins over ICAEN) · **residential unit summary** per floor (flats, m² min/median/max; garages, storage rooms and shops listed separately) · a check of the listing's **claimed m² and floor** · era risks and what to check · ICAEN energy-certificate summary · **façade noise** (day/night dB, Barcelona) · **heritage protection** (Barcelona) · **fibre-cement roof count** for the census section · **direct façade photo URL** · documents that are **not public** · nearest metro / FGC / rail / tram stops within 800 m (`transit`, static data) |
| `compare_buildings` | 2–15 addresses screened and ranked by a simple risk score (era severity + median energy letter). It's for sorting a shortlist, not a verdict. |
| `energy_certificates` | Raw certificate records for a building, or within 25–200 m of an address |
| `find_listing_building` | Street + listing facts → ranked candidate house numbers (see below) |
| `match_cross_portal_listings` | One listing vs. candidate duplicates on other portals / agencies → match level and any address they reveal |
| `extract_habitaclia_listing` | A Habitaclia listing URL (or its HTML) → street + house number, pin, floor, build year, energy certificate and other facts read from the page's embedded JSON, plus a ready-to-use `identify_listing_input` |
| `visual_building_cues` | Façade imagery links, obstruction by direction at a floor, direct-sun hours |

## Finding the building behind a listing (deterministic)

A flat for sale must have a registered energy certificate. The ICAEN register lists, for every certificate, the street, number, floor, door, area, build year, energy letter, kWh/m² and CO₂. The script pulls every certificate on the street and scores each one against the listing's facts, using fixed rules:

| Signal from listing | Points |
|---|---|
| kWh/m² exact (±0.05) / within 2% / mismatch | +50 / +30 / −10 |
| CO₂ exact / within 2% / mismatch | +25 / +15 / −5 |
| Area fits (built area: cert = 75–100% of listing; useful area: ±3%) / close / off | +20 / +8 / −10 |
| Floor equal (normalises "3º", "03", "bajo", "principal", "ático"…) / one step apart among low floors (bajo↔entresuelo↔principal↔1º↔2º) / different | +15 / +7 / −8 |
| Energy letter equal / different | +10 / −10 |
| Year exact / ±3 / off | +10 / +5 / −5 |

Certificates are grouped by building, using the first 14 characters of the cadastral reference. Ties are broken by certificate ID, then by house number, so the same inputs always give the same output.

**Postcode filter:** `--postcode 08041` (or several, comma-separated). Use it on long streets such as Passeig de Maragall, Diagonal or Gran Via. Without it, the output lists the postcodes the street spans and warns you.

**Cadastre cross-check:** the top 5 buildings are re-scored using the **Cadastre** build year instead of the certificate's self-reported year. Any certificate whose year differs by more than 3 years is flagged, e.g. `ICAEN says 2024, Cadastre says 1975` (the Huelva case). Each candidate also gets a direct `facadePhoto` image URL.

```bash
npm run build
npm run find -- --street "Carrer de Pallars" --city Barcelona \
  --area 82 --floor 3 --year 1968 --letter E --kwh 187.4 --co2 41.2
# add --json for machine output, --from/--to to limit house numbers
```

**Tip:** the energy-label image in a listing usually shows the exact kWh/m²·year and kg CO₂/m²·year values. With those two numbers the match is usually unique.

**Limits:**
- It can't find a flat whose certificate was never registered (rare for legal sales).
- It doesn't use the façade photo. Photo matching isn't reliable enough to be deterministic. Each candidate gets a Cadastre link that shows the official façade photo, so you can confirm by eye.

How a lookup flows:

```
address ──ICGC geocoder──▶ lat/lon ──Cadastre RCCOOR──▶ parcel ref (14 chars)
                                                     ├─▶ Cadastre DNPRC ─▶ year, units, use, m²
                                                     └─▶ ICAEN (Socrata) ─▶ energy certificates
year ──▶ era risk profile (from the Dec 2026 build-year report)
```

## Listing-location improvements (v0.3)

All of this is wired into `find_listing_building` (MCP), `findListing()` and the CLI (`node dist/cli.js`).

**Quick wins**

| Feature | How to use it |
|---|---|
| Direct ICAEN lookup | `cert_number` (`--cert 8PSRVP8T1`): exact, case/space-insensitive `num_cas` lookup → `confidence: high`, façade photo, Cadastre link and Cadastre verification. Overrides every other location input. |
| Value-only search | No street or pin needed when `cert_number` or `energy_kwh_m2` / `co2_kg_m2` is given (optional `postal_code`, `municipality` default Barcelona). SoQL on the numeric `energia_prim_ria_no_renovable` / `emissions_de_co2` columns (±2 %, min ±0.05; the real column is spelled `prim_ria`). A kWh+CO₂ pair shared by 1 building is a **unique fingerprint** (+30; `high` only when a certificate matches both exactly and the Cadastre does not contradict the floor); 2–3 buildings get +10 and a rarity note. Ties between several "exact" certificates are broken by the closest figures (`energyDeviation`). |
| Speed & caching | Street mode asks the Cadastre WFS-BU **once** for the whole candidate bbox (instead of one call per candidate). Per-parcel Cadastre calls run with concurrency 4 and still count against the 45-request `Budget`. `cached()` uses the in-memory map; the bulk lookups (WFS buildings and addresses, HUT, premises census) also use the Cloudflare Cache API (`caches.default`, 6 h). Cache API calls share the subrequest quota with `fetch()`, so each one is charged to the `Budget` and skipped when it runs low. Per-parcel lookups stay in memory only; under Node/CLI/tests everything does. |
| Richer inputs | `heating_fuel` (compared with the fuel inferred from ICAEN's heating CO₂/energy ratio — 0.21 gas, 0.17 electricity, 0.26 gas oil — and the biomass / geothermal / solar flags), `has_elevator`, `has_terrace`, `is_duplex` (±1 floor accepted), `ground_floor_shop`, `description`, `poi_constraints`, `avoid_tourist_flats`. Floors accept bajo/baixos/planta baja, entresuelo/entresòl, principal, ático/àtic, sobreático/sobreàtic, 1r/2n/3r/4t, "planta 3", sótano… |
| Text parsing | `description` is parsed (es/ca/en) for "2 min from Verdaguer", "a 5 minutos andando de…", "cerca del metro…", "near Park Güell", "300 m from…" (→ distance constraints; 64 m straight line per walking minute, "near" = 400 m, "next to" = 150 m), "above a pharmacy / encima de una farmacia / sobre un forn", "sin ascensor", "dúplex", "terraza", "tercera planta". Explicit inputs always win over text. |

**Open datasets** (each is one request for all candidates, cached, budgeted, and degrades to a warning — never an error)

| Dataset | Use |
|---|---|
| Cadastre INSPIRE Address (`wfsAD.aspx`) | Official portal coordinates + "does this portal exist?" (`addressPoint`, used for POI distances) |
| Open Data BCN **Registre HUT** (`habitatges-us-turistic`) | Registered tourist flats are reported on each candidate (`touristFlats`), for information only. With `avoid_tourist_flats=true` (default `false`) those buildings are also down-ranked (−2 / −6 / −12) |
| Open Data BCN **Cens de locals en planta baixa** | `ground_floor_shop` / "above a bakery" → +12 when the building's parcel has that activity, −3/−5 when not (`groundFloor`) |
| Open Data BCN **transports** → `public-data/transit.json.gz` (12 KB) | Metro / rail / tram / FGC exits + a few landmarks; resolves POI names to coordinates. Rebuild with `npm run build:transit` |
| Open Data BCN **districtes i barris** (`20170706-districtes-barris`, CC BY 4.0) → `public-data/barris.json.gz` (20 KB) | The 73 barris as simplified polygons; with `neighbourhood` and a pin, buildings clearly outside the stated barri rank lower. Rebuild with `node scripts/build-barris.mjs` |
| Dirección General del Catastro **INSPIRE Buildings, 08900 Barcelona** (ATOM, CC BY 4.0) → `public-data/parcels-summary.json.gz` | Year, floors above ground, dwellings, gross area and use of every building. Radius search inside the city reads it instead of the live Cadastre map (no subrequests). A snapshot: rebuild with `npm run build && node scripts/build-parcels-summary.mjs` (delete the downloaded zip first to fetch a new one) |
| ITE / elevator | No public ITE or lift registry is reachable as open data (probed Open Data BCN and the Generalitat's Socrata). `ite` reports the ICAEN ITE code (and whether the 45-year ITE is overdue); `elevator.likelihood` is a Cadastre heuristic (≥5 residential floors likely, ≤3 unlikely) that only nudges `has_elevator` claims |

**Calibrated scoring.** The integer `score`, `confidence`, `confidenceWhy` and `reasons` are unchanged. Each candidate additionally has `evidence` (one likelihood ratio per fact, see `src/bayes.ts`), `logOdds` (Σ ln LR) and `probability` (softmax over the returned candidates). The LRs are expert priors, not fitted values — use the benchmark to check and re-fit them.

**Confidence.** `high` needs kWh/m² and CO₂ both exact (±0.05), or a ±2% pair matched by only one building in the search scope, or (no CO₂) exact kWh/m² + area + floor, or a certificate number. A ±2% pair shared by several buildings is `medium`.

**`relativeShare`.** The same number as `probability`: a softmax of the ranking score (`exp(score/10)`, normalised over the returned candidates), so it follows the list order and sums to 1. It is a share among the returned candidates only, not an absolute certainty (`evidence` / `logOdds` are diagnostics). Every response repeats this in `scoringNote`; a shared top score is reported as `tie`.

**Aliases and health.** `fetch_listing_pages` and `fetch_metadata` are accepted by both `find_listing_building` and `match_cross_portal_listings`. `GET /health` returns JSON: `status`, `version`, `buildId`, `builtAt` and, with the `CF_VERSION_METADATA` binding, `deployment`.

**Radius coverage.** Parcels are examined exact `year_built` first, then ±1–2, ±3–5, unknown, others (up to 38 per call). `coverage` reports `totalInRadius`, `filtered`, `examined`, `unexamined` and `partial`. The examination is funded before optional checks (places, views, shops), so in dense areas those may be skipped, with a warning. When the Cadastre confirms exact year + floor + flat size, the candidate gets +15, and if none of its certificates can be the listed flat, their floor / letter differences are not counted.

**Benchmark.** `npm run benchmark [-- fixtures/benchmark.sample.json]` replays cases (facts without the house number + truth) through `findListing` against the live services and prints top-1 / top-5 accuracy, MRR, Brier score and log-loss of `probability`, per confidence level. `node dist/scripts/benchmark.js --generate 8 --out my.json` samples real ICAEN certificates into 3 cases each (full values / no energy figures / value-only). Those fixtures come from the register itself, so they are a regression check, not independent ground truth: add listings whose address you verified in the same JSON shape.

### Pre-indexing (optional; D1 / R2 / local shards)

The Worker transparently prefers pre-indexed data when it is bound and falls back to the live Socrata / WFS services otherwise (also for any miss), so nothing changes if you do nothing.

```bash
npm run index:icaen -- --out index-out            # Barcelona ICAEN → icaen/<postcode>.json.gz, schema.sql, icaen-NNNN.sql   (~25 requests)
npm run index:cadastre -- --out index-out --ine 08900   # Cadastre INSPIRE ATOM BU → bu/<tile>.json.gz, bu/_manifest.json, bu-NNNN.sql
# D1 (cert number, value search, buildings by bbox)
wrangler d1 create bcn-icaen && wrangler d1 execute bcn-icaen --remote --file index-out/schema.sql
for f in index-out/*.sql; do wrangler d1 execute bcn-icaen --remote --file $f; done
# R2 (postcode shards for value search, 0.01° tiles for buildings)
wrangler r2 object put bcn-index/icaen/08020.json.gz --file index-out/icaen/08020.json.gz   # … or any S3 sync tool
```

Bind in `wrangler.toml` (see the commented block): `ICAEN_DB` (D1), `INDEX_BUCKET` (R2); `INDEX_ASSETS=1` reads `index/…` shards from the static assets instead. Under Node set `PREINDEX_DIR=index-out`. Lookup order: D1 → R2 → assets → live. D1, R2 and asset-shard reads are charged to the subrequest budget. The index is a snapshot: re-run the scripts to refresh it (certificate-number misses always retry the live register). The ATOM *CP* parcel layer is not exported — the finders only need building year / dwellings / use / envelope.

### Build the Worker bundle

`npm run build:worker` (esbuild → `worker-build/index.js`, `index.min.js`, `meta.json`; Node builtins stay external for `nodejs_compat`; the `ASSETS` binding is preserved). `npx wrangler deploy --dry-run` validates it.

## Blind-test improvements (v0.4)

Nine changes after the blind address-identification test (2 of 5 found). Tests: `src/test/improvements.test.ts`.

| # | Change | Where |
|---|---|---|
| 1 | The "year + floor + flat size" bonus is graded by year distance (15 / 12 / 8 for ±0 / ±2 / ±5) instead of exact-year only: agencies misstate the year by 2–5 years | `structureBonus` in `listingRadius.ts` |
| 2 | A building the Cadastre lists as one huge residential unit (no horizontal division) is flagged `undivided`: no floor / size penalty, kept by the pre-filter | `analyseParcel`, `roughParcel` |
| 3 | Parcels the scoring cannot judge are returned under `anomalies` (kinds `undivided`, `prefilter`, `non_residential`, `no_building`) instead of being dropped silently | `findByRadius` |
| 4 | New-build listings (`new_build`, or "obra nueva" / "rehabilitación integral" in `description`): the year pre-filter is off and plots with no building are fetched from the INSPIRE parcel layer (`wfsCP`, or the `cp/` index) | `fetchVacantPlots` in `cadastre.ts` |
| 5 | Paginated searches return one merged ranking: parcels in `exclude_refs` whose unit list is still cached are re-scored for free (`pagination.mergedFromEarlierPages`, `pagination.rankingScope`) | `findByRadius` |
| 6 | Pre-index: unit lists per city block (`units/<block>.json.gz`, `npm run index:units`), real floor counts from the building parts, empty plots (`cp/`) | `preindex.ts`, `scripts/index-*.ts` |
| 7 | ICAEN `data_entrada`: a certificate registered within a year before the listing (`listed_date`, default today) is weak support; a flat certified twice counts once; whole-building certificates are not compared with the flat's area / floor | `icaen.ts`, `scoreCert` |
| 8 | Benchmark from real listings (`--from-listings`), per-category results, top-3, truths found under `anomalies`, evidence dump (`--dump`) | `scripts/benchmark.ts` |
| 9 | Likelihood ratios can be fitted (`npm run fit:lr`: counts + hill climb, k-fold check) and the list can be ordered by the evidence (`RANK_BY=logodds`) — off by default | `scripts/fit-lr.ts`, `bayes.ts` |

### Follow-ups (v0.4.1)

Tests: `src/test/followups.test.ts`.

- **`verbosity: "compact"`** on `find_listing_building`: the same candidates, order, coverage and pagination without the explanatory notes and per-candidate diagnostics, as one-line JSON (under a third of the size in the tests). `enrichment`, `spatialMap` and `visual` are left out in compact mode; ask for `full` when a result needs explaining.
- **Certificate → Cadastre unit**: a certificate's 20-character reference names one unit; that unit's built m² is compared with the listing's built m² (`signals.unitM2`, +8 / +3 / −6; `matches[].unitBuiltM2`).
- **`operation`** (`sale` / `rent`): a certificate issued for the same purpose is weak support (+2, never a penalty).
- **Distance from the pin** is recorded (`signals.distance`: near / mid / far thirds of the radius) with likelihood ratio 1, so it changes nothing until `fit:lr` fits it.
- **`record_ground_truth`** (MCP tool) and `benchmark.js --add-listing '<json>'`: turn a listing whose address is known into a blind entry of `fixtures/listings.real.json`. The tool stores nothing; append its `entry` to the file (`--add-listing -` reads it from stdin).
- **`npm run smoke`**: about 8 live requests checking that ICAEN columns, the Cadastre building / parcel layers, the unit list and the ATOM feeds still have the shape the code parses; exit code 1 on failure. Run it on a schedule. It has not been run yet (no network where it was written).
- `findByRadius` is split into stages (`filterParcels`, `pickFresh`, `examineShortlist`, `scoreCandidate`, `addVacantPlots`) sharing a `RadiusCtx`; no behaviour change.

### Platform changes (v0.4.2)

Tests: `src/test/platform.test.ts`.

- **`identify_listing`** (new tool): the whole paginated radius search in one call. It runs passes with `exclude_refs` until the circle is covered, the leading candidate is high-confidence, or `max_passes` is reached, merges the candidates of every pass itself (no cache needed) and returns one ranking plus `sweep` (passes, why it stopped, parcels examined). Compact output by default. How many passes fit into one call depends on the deployment:
  - **Self-binding** (`[[services]] binding = "SELF"` pointing at this Worker, see `wrangler.toml`): every pass is its own invocation with its own 50 subrequests, through `POST /internal/find` (behind the same `MCP_PATH_SECRET`).
  - **`SUBREQUEST_LIMIT`**: on a plan that allows more than 50 subrequests, set it and the passes run in-process.
  - Neither: one pass, with a warning that says so. Under Node (Express server, CLI) passes always run in-process.
- **Self-filling unit store** (`UNITS_KV`, a KV namespace): every unit list read from the live Cadastre is written to `units:<block>` at the end of the search and reused for 180 days, so an area the digest keeps searching stops costing live requests. One KV read per city block per request; reads and writes are charged to the subrequest budget. Works next to (after) the crawled `units/` shards.
- **Façade photos as images**: `include_facade_photos: 1–3` on `find_listing_building` / `identify_listing` attaches the Cadastre façade photo of the first candidates as MCP image blocks, each with a caption, so the calling model can compare them with the listing photos in the same turn.
- **`absoluteShare` and `calibration.noneOfThese`**: each candidate's probability of being the listing's building, counting the buildings never examined or not returned and a prior that the true building cannot be scored at all (`priorOutOfScope` 0.15, 0.5 for new-builds — guesses; `fit:lr` replaces the first with the measured rate once 30 cases have the truth among the candidates). `relativeShare` is unchanged.
- **Per-request context** (`src/context.ts`, AsyncLocalStorage): the Worker no longer sets the pre-index, likelihood ratios or `RANK_BY` in module globals; each request carries its own. Node, the CLI and the scripts behave as before.

Not exercised on Cloudflare: the self-binding route, KV, and AsyncLocalStorage under `nodejs_compat` were tested with fakes under Node only. The façade-photo endpoint was not called live; a parcel without a photo is expected to be skipped with a warning.

### Benchmark and fitting

```bash
# 1. listings with a known address -> blind cases (resolves the parcel, hides the number, moves the pin 85–110 m)
node dist/scripts/benchmark.js --from-listings fixtures/listings.real.json --out fixtures/benchmark.real.json
# 2. run it, recording every candidate's evidence (network; ≈ 45 requests per case)
node dist/scripts/benchmark.js fixtures/benchmark.real.json --dump bench.dump.json
# 3. fit offline (seconds, no network); prints defaults vs fitted vs held-out
npm run fit:lr -- bench.dump.json --out lr.fitted.json
# 4. compare, then deploy only if the held-out result beats the defaults
LR_TABLE_FILE=lr.fitted.json node dist/scripts/benchmark.js fixtures/benchmark.real.json --rank logodds
```

To make runs repeatable, set `HTTP_CACHE_DIR=http-cache` (every response is recorded and replayed; `HTTP_CACHE_OFFLINE=1` never goes live; `HTTP_CACHE_MODE=mixed` replays what is there, fetches and records missing **Cadastre** answers at most one per 400 ms, and fails on any other unrecorded URL; see below), `PREINDEX_DIR=index-out` and `PREINDEX_FILL_UNITS=1` (unit lists missing from the index are fetched once and written to it). `node dist/scripts/split.js fixtures/benchmark.real.json` makes the train / holdout split. Results of the 2026-12 hill climb are in `runs/REPORT.md`: ratios fitted on the train cases did not generalise to the holdout set and were removed.

```bash
# mixed mode: everything recorded is replayed; only missing Cadastre answers go to the network, and are kept
HTTP_CACHE_DIR=http-cache HTTP_CACHE_MODE=mixed node dist/scripts/benchmark.js fixtures/benchmark.real.json
```

`HTTP_CACHE_OFFLINE=mixed` means the same. `HTTP_CACHE_MIXED_HOSTS` sets which unrecorded URLs may be fetched: `cadastre` (default), `all`, or a comma list of host names (`cadastre` may be one entry). Contradictory or unknown settings stop the run. ICAEN, geocoding and other non-Cadastre answers must already be recorded unless you widen the list. Error reports sent with HTTP 200 (`ExceptionReport`), 429, 5xx, timeouts and network failures are never recorded; 5xx, timeouts and network failures are retried as usual, 429 and other 4xx are not. The unit fill (`PREINDEX_FILL_UNITS=1`) goes through the same cache, so the mode applies to it too; lists already in the index are read from it directly. The stderr line `replay cache: …` (and `replayCache` in `--json` output) counts replays, live requests and refused misses. Façade photos, listing pages and image-provider calls are outside the cache in every mode.

`fixtures/listings.real.json` holds the five listings of the blind test and the collected ones; add your own in the same shape (`pin` = the portal's own pin when you recorded it). The fitter refuses to trust fewer than 30 cases with the true building among the candidates. In the Worker, set `LR_TABLE_JSON` (the `lr` object of the fitted file) and `RANK_BY=logodds`.

### Unit-list index

```bash
npm run index:cadastre -- --out index-out          # buildings (+ floors), empty plots
npm run index:units -- --index index-out --limit 2000   # resumable crawl of Consulta_DNPRC; ≈ 70 000 parcels for Barcelona
```

Upload `index-out/units/` and `index-out/cp/` next to `bu/` (R2, or `public-data/index/` with `INDEX_ASSETS=1`). A parcel missing from the index is still asked live. D1 users: `bu_parcels` gained `floors_above_ground` and `icaen_certs` gained `escala`, `data_entrada`, `motiu_de_la_certificacio` — recreate the tables from the new `schema.sql`.

Not verified against the live services from the development sandbox (no network there): the `index:units` crawl and the ATOM file names inside the Cadastre zips (`*.buildingpart.gml`, `*.cadastralparcel.gml`). The `wfsCP` request and the three ICAEN columns were checked by hand on 2026-12-18.

## Cross-portal, spatial, view and pin-quality signals

All optional inputs of `find_listing_building`; without them the ranking behaves as before. Each adds `evidence` with a likelihood ratio. The ratios and thresholds are expert priors, **not fitted on ground truth**.

| Signal | Inputs | Output |
|---|---|---|
| **Cross-portal duplicates** (`src/crossPortal.ts`) | `cross_portal_listings[]`, `price_eur`, `rooms`, `bathrooms`, `agency_name`, `photo_hashes`, `fetch_listing_pages` | `crossPortal.matches`, `leakedAddress`, `addressClues` |
| **Named places** (`src/spatialLikelihood.ts`) | `description` | `spatialMap` (anchors, walking radius), `spatial` per candidate |
| **Views, light, imagery** (`src/visualMatch.ts`) | `orientation`, `description`, `floor` | `view`, `imagery` per candidate, `visual` |
| **Pin quality and fee** (`src/portalMetadata.ts`) | `lat`/`lon`, `portal_metadata`, `community_fee_eur`, `widen_snapped_pin` | `pinQuality`, `communityFee` |

**Duplicates.** You gather the candidates (browser, agent, Firecrawl). Price (±5%), m², rooms, bathrooms, floor, agency and photos are compared. A match is `high` only with an identical photo, or three agreeing facts including floor, agency or house number. Only `high` matches count as `leakedAddress`; if they disagree, none is applied. A revealed street is searched only when you gave no other location.

**Portal terms.** Nothing is scraped by default. `fetch_listing_pages` / `fetch_metadata` reads single public pages' JSON-LD / OpenGraph, after `robots.txt`, with an honest User-Agent. 401/403/429 and bot checks are reported and never retried or bypassed. Portals' terms may forbid automated reading even where `robots.txt` allows it; leaving the option off keeps you to data you supplied.

**Photos.** dHash + colour histogram in pure TypeScript (`jpeg-js`, PNG via `DecompressionStream`). WebP/AVIF are not decoded; blocked or undecodable images fall back to comparing file names.

**Places.** `transit.json.gz` first, then Nominatim (≤ 3 per call, ≥ 1.1 s apart, cached), then one Overpass query (bus lines, supermarkets, misses). Walking distance ≈ straight line × 1.28 at 80 m/min. The rate spacing is per isolate, so heavy multi-user traffic needs your own geocoder.

**Views.** Heights come from ICGC's 1 m LiDAR terrain-plus-buildings model (`elevacions-territorial` WMS, CC BY 4.0). Rays are cast from the building's point to find the neighbour in each direction. It does not know which façade the flat is on, ignores trees and balconies, and reads very low or irregular blocks roughly.

**Pin.** Signals: ≤ 3 decimals, `showAddress=false`, pin on the geocoder's street or neighbourhood point, pin > 12 m from any building. With `widen_snapped_pin` (default on in MCP and CLI; off in the `findListing()` library unless `showAddress=false`) a **default** radius grows to 250–300 m. An explicit `radius_m` is never changed. Rounded coordinates alone widen only inside Barcelona city.

**Pin kind** (`pin_kind`, v0.5). Portals place the pin in different ways, and the distance to it means different things:

| `pin_kind` | When | Effect |
|---|---|---|
| `exact` | Idealista or Fotocasa with the address shown (Fotocasa: coordinate accuracy 1); Habitaclia new developments (pins with 6–7 decimals) | Up to +200 for the building the pin stands on (distance to the footprint box, σ 12 m); up to +150 for the building whose entrance on the listed street is at the pin (σ 8 m, not for new-build listings); parcels within 45 m are read first and never pre-filtered |
| `jittered` | Habitaclia second-hand listings (pins with 11+ decimals, moved 20–100 m) | Up to −20 for a building within 20 m of the pin, nothing at 28–40 m, up to −40 from 140 m |
| not given | Anything else, including a pin you estimated yourself | The far-pin penalty only, as before |

Without `pin_kind` it is read from `portal_metadata` (`portal`, `showAddress`) where a rounded coordinate cannot mislead. Pass `lat` / `lon` unrounded. For a new-build listing, plots with no building in the Cadastre are ranked as candidates too.

**Community fee.** ≤ €35 suggests a walk-up, €80+ a lift, €110+ lift plus porter or shared services; thresholds shift with the number of dwellings. It needs Cadastre floor counts, so street-only searches report it without scoring.

**Optional credentials** (Worker secrets or environment variables):

| Variable | Without it |
|---|---|
| `MAPILLARY_ACCESS_TOKEN` | `mapillary.available: false` plus a web viewer link |
| `GOOGLE_MAPS_API_KEY` | Street View viewer link only (with it: pano date and heading; the key is never returned) |

```bash
wrangler secret put MAPILLARY_ACCESS_TOKEN
wrangler secret put GOOGLE_MAPS_API_KEY
```

The URL fetcher rejects IP-literal and private hostnames and re-checks redirects. It does not resolve DNS, so a public name pointing at a private address is not caught on a self-hosted Node server.

## v0.2 layers

| Layer | Source | How it's queried | Scope |
|---|---|---|---|
| Unit summary | Cadastre `Consulta_DNPRC` | one call per unit (throttled 150 ms, cached 6 h, max 80 units) | Spain |
| Façade photo | Cadastre `OVCFotoFachada.svc/RecuperarFotoFachadaGet?ReferenciaCatastral=<14>` | direct image URL | Spain |
| Noise | Barcelona *Mapa Estratègic de Soroll*, façade layer (GeoPackage, keyed by cadastral ref) | **prepared at build time** → `data/noise.json` (loudest and quietest façade, Lden and Ln) | Barcelona city |
| Heritage | Barcelona *Catàleg del Patrimoni Arquitectònic Protegit* (shapefile) | **prepared at build time** → `data/heritage.json`, point within 12 m of a protected polygon | Barcelona city |
| Asbestos | Generalitat fibre-cement roof census (Socrata `4hui-un4t`) + INE census sections (OGC API) | live; **aggregate per census section**, not per roof | Catalonia |

`npm run prepare-data` downloads about 180 MB and writes the two JSON files. The Dockerfile runs it during `fly deploy`. If a download fails, that layer is skipped and the tool says so; nothing else breaks.

**Important caveat on asbestos:** the open dataset only gives counts per census section. "12 fibre-cement roofs in this section" is context; it doesn't mean your roof has asbestos. The tool always includes the ICGC viewer link for a per-roof visual check.

**Caveat on heritage:** the address point sits on the street, so very large plots may need a manual look in the planning portal (PIU). Protection levels: A = national monument (BCIN), B = local heritage (BCIL), C = protected under planning rules (often the façade), D = recorded for documentation only.

## Data sources (all free; the two optional keys are listed above)

- **ICGC geocoder:** `eines.icgc.cat/geocodificador/cerca` ([docs](https://openicgc.github.io/geocodificador-doc_en))
- **Cadastre free web services:** `ovc.catastro.meh.es/OVCServWeb/OVCWcfCallejero/...` ([docs PDF](https://www.catastro.hacienda.gob.es/ws/Webservices_Libres.pdf))
- **ICAEN energy-certificate register:** Socrata dataset `j6ii-t3w2` on `analisi.transparenciacatalunya.cat` (~1.34 M rows). Optional `SOCRATA_APP_TOKEN` raises rate limits.
- **ICGC elevations:** `geoserveis.icgc.cat/servei/catalunya/elevacions-territorial/wms` (GetFeatureInfo)
- **OpenStreetMap:** Nominatim and Overpass (© OpenStreetMap contributors, ODbL)
- **Asbestos roofs:** the ICGC viewer `visors.icgc.cat/fibrociment-cobertes` has **no public API** I could find, so the tool returns the link only.

**Not available anywhere public:** ITE reports and aluminosis studies. The tool lists them under `notPublic` as a reminder to ask for them.

## ⚠️ v0.2 additions also untested against live services

Most likely to need a tweak on the first real run:
- **Cadastre list XML (`lrcdnp`):** whether `loint` (floor/door) is present in the list response.
- **Noise GeoPackage column names:** matched by regex on `ref…cadastr…` and `total_lden`/`total_ln`. `prepare-data` prints the columns it found.
- **Heritage shapefile:** zip contents, coordinate system (ED50 is auto-shifted if the `.prj` says so), attribute names.
- **INE OGC API collection id** for census sections: discovered at runtime by a name match on `secc`.

## ⚠️ Not yet tested against the live services (v0.1)

It was written in a sandbox that can't reach these government sites. The parsers are unit-tested against sample payloads built from the documentation, and the MCP layer was tested locally (initialize + tools/list). **Run the smoke test below before relying on it.** The parts most likely to need a tweak:

1. **Geocoder property names** (`etiqueta`, `municipi`): only the label is cosmetic; lat/lon come from GeoJSON geometry.
2. **Cadastre RCCOOR XML shape** (`coord > pc > pc1/pc2`).
3. **ICAEN `starts_with()` on `referencia_cadastral`.** If some certificates store only 14 chars or have spaces, matching falls back to a 25 m radius.

## Run locally

```bash
npm install
npm test            # offline parser tests
npm run dev         # http://localhost:8080/mcp
```

Smoke test (live):

```bash
H='-H content-type:application/json -H accept:application/json,text/event-stream'
curl -s $H localhost:8080/mcp -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"screen_building","arguments":{"address_or_ref":"Carrer de Pallars 120, Barcelona"}}}'
```

You should see a `yearBuilt`, a `cadastre.parcelRef` and `energy.count > 0`. Check `warnings` for anything that failed.

## Deploy to Fly.io

```bash
fly launch --no-deploy --copy-config      # accept fly.toml; rename app if taken
fly secrets set MCP_PATH_SECRET=$(openssl rand -hex 16)   # optional, recommended
fly deploy
```

The endpoint is `https://<app>.fly.dev/mcp/<secret>`, or `/mcp` without a secret. The machine sleeps when idle (`auto_stop_machines`), so cost is close to zero and the first call after idle takes ~2 s longer.

**Why a secret path:** claude.ai custom connectors accept no-auth or OAuth servers, not static bearer tokens. The data is public anyway, so the secret only stops strangers from using your Fly machine.

## Add to Claude

claude.ai → Settings → Connectors → **Add custom connector** → paste the URL above. It then works on web, desktop and the mobile app.

## Ideas for later

- Asbestos: if ICGC publishes a WFS for the fibre-cement layer, add a point-in-polygon check.
- Barcelona Portal d'Informació Urbanística: planning status (useful for houses in *urbanitzacions*).
- Fit the likelihood ratios of the newer signals on verified listings (`npm run benchmark`).
