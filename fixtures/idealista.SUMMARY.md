# Idealista Barcelona Benchmark Dataset — Summary

**Generated:** 2026-12-19
**Output file:** `fixtures/idealista.cases.json`
**Cases:** 125 (47 kept from before, 78 added; cap 150)
**Train/holdout split:** train 88 / holdout 37, 0 shared parcelRefs

## Funnel (this run)

| Stage | Count |
|---|---:|
| Search pages scanned (candidates file) | 115 |
| Listing cards scanned (candidates file) | 4266 |
| Candidates | 128 |
| Scraped detail pages | 128 |
| Already a case or dropped before | 0 |
| Candidates without a scraped page | 0 |
| Parsed with one house number in Barcelona | 128 |
| Sent to verification | 128 |
| Added unique buildings | 78 |
| Dropped | 48 |
| Lookup errors (retried on the next run) | 2 |
| Not checked (cap reached or stopped) | 0 |

## Districts

| District | Cases | Added |
|---|---:|---:|
| Les Corts | 15 | 13 |
| Sarrià-Sant Gervasi | 15 | 13 |
| Gràcia | 14 | 10 |
| Nou Barris | 13 | 9 |
| Ciutat Vella | 12 | 6 |
| Horta Guinardó | 12 | 10 |
| Sants-Montjuïc | 12 | 6 |
| Sant Andreu | 11 | 7 |
| Sant Martí | 11 | 4 |
| Eixample | 10 | 0 |

## Categories

| Category | Cases |
|---|---:|
| second-hand | 79 |
| new-build | 15 |
| ground | 10 |
| no-energy | 9 |
| placeholder-energy | 7 |
| top-floor | 5 |

## Energy data

| Energy | Cases |
|---|---:|
| Numeric values | 82 |
| Letter only | 24 |
| Placeholder values | 7 |
| No data (exempt) | 5 |
| No data (en_tramite) | 4 |
| No data (missing) | 2 |
| No data (exento) | 1 |

## Portal pin to Cadastre building (metres)

| Pins | n | Min | Median | Mean | P90 | Max |
|---|---:|---:|---:|---:|---:|---:|
| All | 124 | 0.3 | 8.5 | 16.5 | 43.5 | 115.7 |
| Added in this run | 78 | 0.3 | 8.8 | 18.1 | 43.5 | 115.7 |

## Audit

- Duplicate ids: 0. Duplicate 14-char parcelRefs: 0. Existing cases unchanged.
- Digits in `facts.street`: 0 in added cases; pre-existing, left unchanged: idealista-111525467 ("Carrer dels Motors 119").
- Postcode or street + number leaks in added `facts.description`: 0.

## 6. Key Findings & Data / Scraping Issues Encountered

1. **Important `bcn-building-mcp` geocoder finding (Spanish vs Catalan street prefixes):**
   Idealista displays Spanish street prefixes (`Calle de ...`, `Avenida ...`, `Plaza ...`, `Paseo ...`). When passed directly to `screen_building`, 36 of 55 Barcelona addresses either failed to resolve or mis-resolved to unrelated streets containing `"Call"` (`Carrer del Call`) or suffix `"C"` (e.g. `Calle de València 351` -> `Carrer de València 603 C`, `Calle del Consell de Cent 330` -> Tàrrega). Normalizing Spanish prefixes to Catalan (`Carrer`, `Avinguda`, `Plaça`, `Passeig`) before calling `screen_building` (with Cadastre `Consulta_RCCOOR` fallback verified via `screen_building(ref14)`) recovered 32 of those 36 cleanly. **We strongly recommend adding Spanish→Catalan prefix normalization in `bcn-building-mcp`'s geocoder/address parser.**
2. **Idealista search-page municipality leakage:**
   Citywide `venta-viviendas/barcelona-barcelona/` pages mix in promoted/nearby listings from Badalona, Esplugues, Hospitalet, Santa Coloma, Cerdanyola, etc. Filtering strictly to titles ending in `, Barcelona` and verifying `location.municipality === "Barcelona"` eliminated all non-Barcelona listings.
3. **Firecrawl reliability:**
   Zero rate-limit or bot-block errors across 24 search pages + 55 detail pages (79 total scrapes in polite batches of 7).

## Dropped listings

| Reason (this run) | Count |
|---|---:|
| Cadastre parcel has another house number | 27 |
| Cadastre parcel has no residential unit | 11 |
| pin more than 150 m from the building | 5 |
| geocoder returned another house number | 3 |
| Cadastre parcel is on another street | 1 |
| number exists only as lettered portals on several parcels | 1 |

| ID | Idealista address | Drop reason |
|---|---:|---:|
| idealista-112611076 | Calle Ferrocarrils Catalans, 6 | pin-to-cadastre distance too large (309.7 m; resolved: Carrer dels Ferrocarrils Catalans 6, Barcelona) |
| idealista-112049609 | Avenida del Carrilet, 8 | no valid 14-char parcelRef (tried "Avinguda del Carrilet 8, Barcelona") |
| idealista-112050014 | Avenida del Carrilet, 6 | no valid 14-char parcelRef (tried "Avinguda del Carrilet 6, Barcelona") |
| idealista-113022078 | Calle can peguera, 12 | pin-to-cadastre distance too large (1692.8 m; resolved: Carrer de la Cantera 12-14, Barcelona) |
| idealista-111058444 | Calle d'Arenys, 109 | geocoder resolved wrong house number (Carrer d'Arenys 44 C, Barcelona, 144.8 m from exact pin) |
| idealista-113338855 | Calle del Cardenal Reig, 26 | geocoder resolved wrong house number (Carrer del Cardenal Reig 38 C, Barcelona, 144 m from exact pin) |
| idealista-112051150 | Calle de Parcerisa, 27 | geocoder resolved wrong house number (CL PARCERISA 32(X) N2-32(X) BARCELONA (BARCELONA), 114.3 m from exact pin) |
| idealista-107862310 | Calle de Ca n'Oliva , 48, 54 | geocoder resolved wrong house number (Carrer de Ca n'Oliva 43-47, Barcelona, 189 m from exact pin) |
| idealista-111058443 | Calle d'Arenys, 109 | Cadastre parcel has no residential unit (CL ARENYS 109 N2-111 BARCELONA (BARCELONA)) |
| idealista-112692437 | Calle de los Castillejos, 417 | Cadastre parcel has another house number (RD GUINARDO 64 N2-72 BARCELONA (BARCELONA)) |
| idealista-112499133 | Doctor Ferran, 6 | Cadastre parcel has another house number (AV DIAGONAL 672(B) BARCELONA (BARCELONA)) |
| idealista-111697839 | Avenida de Madrid, 191 | Cadastre parcel has another house number (AV MADRID 189 BARCELONA (BARCELONA)) |
| idealista-112075111 | Calle de Nicaragua, 75 | Cadastre parcel has another house number (CL NICARAGUA 71 BARCELONA (BARCELONA)) |
| idealista-113251641 | Calle de Manila, 52 | Cadastre parcel has another house number (CL MANILA 46 BARCELONA (BARCELONA)) |
| idealista-108893019 | De Palomar, 70 | Cadastre parcel has another house number (CL FERNANDO PESSOA 30 N2-42 BARCELONA (BARCELONA)) |
| idealista-111178450 | Calle Bernat Bransi, 58 | Cadastre parcel has another house number (CL BERNAT BRANSI 48 BARCELONA (BARCELONA)) |
| idealista-113153949 | Calle del Foc Follet, 1 | Cadastre parcel has another house number (CL FORMIGA 17 BARCELONA (BARCELONA)) |
| idealista-110801754 | Calle Martin Luther King 39, 47 | geocoder returned another house number (Carrer de Martin Luther King 51 D, Barcelona) |
| idealista-112134631 | Calle del Duc, 22 | geocoder returned another house number (Carrer del Duc 16, Barcelona) |
| idealista-111288117 | Plaza del Duc de Medinaceli, 3 | Cadastre parcel has another house number (CL AMPLE 2 BARCELONA (BARCELONA)) |
| idealista-111793252 | Calle de Jaume Giralt, 3 | Cadastre parcel has another house number (CL JAUME GIRALT 1 BARCELONA (BARCELONA)) |
| idealista-113311346 | Calle de Fernando Pessoa, 30 | Cadastre parcel has no residential unit (CL FERNANDO PESSOA 30 N2-42 BARCELONA (BARCELONA)) |
| idealista-113046864 | Calle d'Andalusia, 20 | Cadastre parcel has another house number (CL ANDALUSIA 18 BARCELONA (BARCELONA)) |
| idealista-112015160 | Calle del Plom, 23 | Cadastre parcel has no residential unit (CL PLOM 23(B) BARCELONA (BARCELONA)) |
| idealista-113295690 | Calle de Felipe de Paz, 25 | Cadastre parcel has another house number (CL FELIPE DE PAZ 21 BARCELONA (BARCELONA)) |
| idealista-111364317 | Paseo de Garcia Fària, 57 | Cadastre parcel has another house number (CL JOSEP FERRATER I MORA 8 N2-10 BARCELONA (BARCELONA)) |
| idealista-111528465 | Calle de Teodor Roviralta, 46 | Cadastre parcel has no residential unit (CL TEODOR ROVIRALTA 46(U) BARCELONA (BARCELONA)) |
| idealista-113324160 | Moragas, 22 | Cadastre parcel has another house number (CL MORAGAS 10 BARCELONA (BARCELONA)) |
| idealista-113125607 | Calle de Gomis, 78 | Cadastre parcel has no residential unit (CL GOMIS 78 BARCELONA (BARCELONA)) |
| idealista-101508938 | Calle Murcia, 22 | Cadastre parcel has no residential unit (CL MURCIA 22 BARCELONA (BARCELONA)) |
| idealista-113227843 | Calle de Joan Güell, 160 | pin more than 150 m from the building (190.3 m, Carrer de Joan Güell 160-162, Barcelona) |
| idealista-113268898 | Calle de Guitard, 66 | Cadastre parcel has another house number (CL GUITARD 64 BARCELONA (BARCELONA)) |
| idealista-113313169 | Calle del Tenor Masini, 114 | pin more than 150 m from the building (202.7 m, Carrer del Tenor Masini 114, Barcelona) |
| idealista-107390299 | Calle dels Cecs de Sant Cugat, 12 | Cadastre parcel has another house number (CL ASSAONADORS 19 BARCELONA (BARCELONA)) |
| idealista-101649888 | Calle del Doctor Aiguader, 7 | Cadastre parcel has another house number (CL DOCTOR AIGUADER 1 N2-13 BARCELONA (BARCELONA)) |
| idealista-112086770 | Calle Consell de Cent, 550 | Cadastre parcel has no residential unit (CL CONSELL DE CENT 550 BARCELONA (BARCELONA)) |
| idealista-113313163 | De Fastenrath, 96 | Cadastre parcel has no residential unit (CL FASTENRATH 96 N2-98 BARCELONA (BARCELONA)) |
| idealista-113312661 | Riera Marcellí, 2 | Cadastre parcel is on another street (RR MARCEL.LI 2 BARCELONA (BARCELONA)) |
| idealista-112413444 | Calle de la Madriguera, 1 | Cadastre parcel has no residential unit (CL MADRIGUERA 1 BARCELONA (BARCELONA)) |
| idealista-113261788 | Calle Gran de Sant Andreu, 180 | pin more than 150 m from the building (498.7 m, Carrer Gran de Sant Andreu 180, Barcelona) |
| idealista-113059807 | Calle de Sagués, 13 | geocoder returned another house number (Carrer de Sagués 11-15, Barcelona) |
| idealista-112597288 | Calle Gran de Gràcia, 230 | Cadastre parcel has another house number (CL GRAN DE GRACIA 228 BARCELONA (BARCELONA)) |
| idealista-111894253 | Paseo de Fabra i Puig, 200 | Cadastre parcel has another house number (PS FABRA I PUIG 196 BARCELONA (BARCELONA)) |
| idealista-112896441 | Calle Maladeta, 104 | Cadastre parcel has no residential unit (CL MALADETA 104 N2-108 BARCELONA (BARCELONA)) |
| idealista-101607418 | Palmeres, 20 | Cadastre parcel has another house number (CL ESPIELL 9 BARCELONA (BARCELONA)) |
| idealista-108009679 | Calle Selva, 13 | Cadastre parcel has no residential unit (CL SELVA DE 13 N2-17 BARCELONA (BARCELONA)) |
| idealista-110363061 | Calle de Mèrida, 9 | Cadastre parcel has another house number (PJ POSOLTEGA 1(X) BARCELONA (BARCELONA)) |
| idealista-113261792 | Borriana, 40 | pin more than 150 m from the building (153.6 m, Carrer de Borriana 40, Barcelona) |
| idealista-112583820 | Calle Olesa, 55 | Cadastre parcel has another house number (CL CIENFUEGOS 2 BARCELONA (BARCELONA)) |
| idealista-113312496 | Calle de Buenaventura Muñoz, 17 | Cadastre parcel has another house number (CL NAPOLS 21 BARCELONA (BARCELONA)) |
| idealista-104084449 | Calle de Tarba, 10 | Cadastre parcel has another house number (CL TARBA 2 BARCELONA (BARCELONA)) |
| idealista-112420459 | Oristany, 6 | Cadastre parcel has another house number (CL ORISTANY 2 BARCELONA (BARCELONA)) |
| idealista-112135686 | Marsala, 10 | Cadastre parcel has another house number (CL MARSALA 6 BARCELONA (BARCELONA)) |
| idealista-110716865 | Calle de la Font d'en Canyelles, 92 | number exists only as lettered portals on several parcels |
| idealista-113241169 | Paseo de la Peira, 70 | Cadastre parcel has another house number (CL BERET 60 BARCELONA (BARCELONA)) |
| idealista-113217834 | Travesía de Dalt, 16 | pin more than 150 m from the building (337.4 m, Travessera de Dalt 16, Barcelona) |
