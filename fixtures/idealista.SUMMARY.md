# Idealista Barcelona Benchmark Dataset — Summary

**Generated:** 2026-12-18  
**Output file:** `/workspace/flat-watch-research/idealista-test-dataset/idealista_cases.json`  
**Schema compatibility:** Matches `/workspace/bcn-building-mcp/fixtures/habitaclia.cases.json` (`{ description, cases: [{ id, category, note, facts, truth }] }`) plus an `idealistaMeta` object on each case for full Idealista-specific fields (`exactAddress`, `postalCode`, `pinLat/Lon`, `trueLat/Lon`, `pinDistanceM`, `cadastreYearBuilt`, `descriptionRaw`, `photoUrls`).

---

## 1. Funnel & Counts

| Stage | Count |
|---|---:|
| Local alert/seen Idealista IDs checked (`idealista-seen.json`, `scraped-2026-12-17.json`, bot email threads) | 72 seen IDs / 6 scraped / 7 email IDs (0 with exact street + house number) |
| Idealista Barcelona search pages scanned via Firecrawl (24 pages across all 10 districts + citywide relevance/recent/price-asc) | ~1,040 listing cards scanned |
| Unique exact-address Barcelona listings found (street + house number, excluding `s/n` & non-Barcelona municipalities) | 59 total / 55 unique street+number |
| Full detail pages scraped cleanly via Firecrawl (`markdown` + `rawHtml`) | 55 / 55 (0 scrape errors) |
| **Cadastre-verified unique-building (`ref14`) cases saved** | **47** |
| Dropped (failed Cadastre resolution or wrong-number geocoder match) | 8 |

---

## 2. Breakdown by District (all 10 Barcelona districts covered)

| District | Cases |
|---|---:|
| Eixample | 10 |
| Sant Martí | 7 |
| Sants-Montjuïc | 6 |
| Ciutat Vella | 6 |
| Sant Andreu | 4 |
| Gràcia | 4 |
| Nou Barris | 4 |
| Horta Guinardó | 2 |
| Sarrià-Sant Gervasi | 2 |
| Les Corts | 2 |

Unique barris represented: **32**.

---

## 3. Breakdown by Category

| Category | Cases |
|---|---:|
| `second-hand` | 28 |
| `new-build` | 10 |
| `no-energy` | 4 |
| `ground` | 3 |
| `placeholder-energy` | 2 |

---

## 4. Feature & Data Availability (47 verified cases)

| Signal | Count | Share |
|---|---:|---:|
| Exact energy values (kWh/m² and/or kg CO₂/m², non-placeholder) | 30 | 64% |
| Energy letter only (no numeric kWh/CO₂) | 9 | 19% |
| Placeholder energy values (e.g. 999/99, 500/75, 0/0) | 2 | 4% |
| No energy certificate data (en trámite / exento / absent) | 6 | 13% |
| Listing build year (`yearBuilt`) present | 19 | 40% |
| Usable area (`usableM2`) present | 24 | 51% |
| Floor present | 46 | 98% |
| Photos extracted (top 5–8 URLs, floor plan first when available) | 43 | 91% |
| Portal map pin present (`pinLat/Lon` from Google Static Maps URL) | 46 | 98% |

---

## 5. Portal Map Pin vs True Cadastre Building Distance

For the **46** verified cases with an Idealista map pin (all marked `addressVisibility: "EXACT"`):
- **Min:** 0.6 m
- **Median:** 8.1 m
- **Mean:** 13.9 m
- **P90:** 45.3 m
- **Max:** 79.5 m

> **Note for blind benchmarking:** Because Idealista listings with visible house numbers also carry `addressVisibility: "EXACT"` pins (median 8.1 m from Cadastre centroid, similar to Habitaclia's 7.7 m exact pins), Claude's benchmark runner can test both (a) as-is with Idealista's real pin, and (b) with synthetic 85–110 m pin jitter (via `--from-listings` style offset) to simulate hidden-address Idealista listings whose pins are approximate.

---

## 6. Key Findings & Data / Scraping Issues Encountered

1. **Important `bcn-building-mcp` geocoder finding (Spanish vs Catalan street prefixes):**
   Idealista displays Spanish street prefixes (`Calle de ...`, `Avenida ...`, `Plaza ...`, `Paseo ...`). When passed directly to `screen_building`, 36 of 55 Barcelona addresses either failed to resolve or mis-resolved to unrelated streets containing `"Call"` (`Carrer del Call`) or suffix `"C"` (e.g. `Calle de València 351` -> `Carrer de València 603 C`, `Calle del Consell de Cent 330` -> Tàrrega). Normalizing Spanish prefixes to Catalan (`Carrer`, `Avinguda`, `Plaça`, `Passeig`) before calling `screen_building` (with Cadastre `Consulta_RCCOOR` fallback verified via `screen_building(ref14)`) recovered 32 of those 36 cleanly. **We strongly recommend adding Spanish→Catalan prefix normalization in `bcn-building-mcp`'s geocoder/address parser.**
2. **Idealista search-page municipality leakage:**
   Citywide `venta-viviendas/barcelona-barcelona/` pages mix in promoted/nearby listings from Badalona, Esplugues, Hospitalet, Santa Coloma, Cerdanyola, etc. Filtering strictly to titles ending in `, Barcelona` and verifying `location.municipality === "Barcelona"` eliminated all non-Barcelona listings.
3. **Firecrawl reliability:**
   Zero rate-limit or bot-block errors across 24 search pages + 55 detail pages (79 total scrapes in polite batches of 7).
4. **Dropped listings (8 total, logged for transparency):**

| ID | Idealista Address | Drop Reason |
|---|---|---|
| `idealista-112611076` | Calle Ferrocarrils Catalans, 6 | pin-to-cadastre distance too large (309.7 m; resolved: Carrer dels Ferrocarrils Catalans 6, Barcelona) |
| `idealista-112049609` | Avenida del Carrilet, 8 | no valid 14-char parcelRef (tried "Avinguda del Carrilet 8, Barcelona") |
| `idealista-112050014` | Avenida del Carrilet, 6 | no valid 14-char parcelRef (tried "Avinguda del Carrilet 6, Barcelona") |
| `idealista-113022078` | Calle can peguera, 12 | pin-to-cadastre distance too large (1692.8 m; resolved: Carrer de la Cantera 12-14, Barcelona) |
| `idealista-111058444` | Calle d'Arenys, 109 | geocoder resolved wrong house number (Carrer d'Arenys 44 C, Barcelona, 144.8 m from exact pin) |
| `idealista-113338855` | Calle del Cardenal Reig, 26 | geocoder resolved wrong house number (Carrer del Cardenal Reig 38 C, Barcelona, 144 m from exact pin) |
| `idealista-112051150` | Calle de Parcerisa, 27 | geocoder resolved wrong house number (CL PARCERISA 32(X) N2-32(X) BARCELONA (BARCELONA), 114.3 m from exact pin) |
| `idealista-107862310` | Calle de Ca n'Oliva , 48, 54 | geocoder resolved wrong house number (Carrer de Ca n'Oliva 43-47, Barcelona, 189 m from exact pin) |
