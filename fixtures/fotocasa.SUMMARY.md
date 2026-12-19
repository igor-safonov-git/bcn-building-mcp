# Fotocasa Barcelona Benchmark Dataset — Summary

**Generated:** 2026-12-19
**Output file:** `fixtures/fotocasa.cases.json`
**Target:** 120 · **Verified:** 120
**Train/holdout split:** train 84 / holdout 36, 0 shared parcelRefs

## Funnel

| Stage | Count |
|---|---:|
| Search pages read | 89 |
| Unique listings seen | 2232 |
| …showing street + one house number | 334 |
| Detail pages read | 316 |
| Verified unique buildings | 120 |
| Dropped | 199 |

## Districts

| District | Cases |
|---|---:|
| Ciutat Vella | 12 |
| Eixample | 12 |
| Gràcia | 12 |
| Horta - Guinardó | 12 |
| Les Corts | 12 |
| Nou Barris | 12 |
| Sant Andreu | 12 |
| Sant Martí | 12 |
| Sants - Montjuïc | 12 |
| Sarrià - Sant Gervasi | 12 |

## Categories

| Category | Cases |
|---|---:|
| second-hand | 55 |
| placeholder-energy | 24 |
| new-build | 18 |
| top-floor | 13 |
| ground | 10 |

## Energy data

| Energy | Cases |
|---|---:|
| Numeric values | 88 |
| Placeholder values | 32 |

## Portal pin to Cadastre building (metres)

| Pins | n | Min | Median | Mean | P90 | Max |
|---|---:|---:|---:|---:|---:|---:|
| All | 120 | 0.0 | 10.9 | 13.4 | 28.7 | 82.0 |
| accuracy=1 | 109 | 0.0 | 10.5 | 12.7 | 26.6 | 82.0 |
| accuracy=0 | 11 | 8.6 | 21.3 | 20.8 | 35.0 | 35.6 |

## Drop reasons

| Reason | Count |
|---|---:|
| building already collected | 103 |
| Cadastre parcel has another house number | 64 |
| lookup error (retried on the next run) | 19 |
| Cadastre parcel has no residential unit | 5 |
| geocoder returned another house number | 2 |
| geocoder returned another street | 2 |
| number exists only as lettered portals on several parcels | 2 |
| geocoder found no match | 1 |
| listing is not in Barcelona | 1 |

| ID | Listing address | Reason | Detail |
|---|---:|---:|---:|
| fotocasa-190651507 | Gran Via de Les Corts Catalanes, 751, Fort Pienc | number exists only as lettered portals on several parcels |  |
| fotocasa-188918618 | Carrer de la Font D'en Canyelles, 92, Verdum | number exists only as lettered portals on several parcels |  |
| fotocasa-191069578 | Calle Mare de Déu de Les Neus, 42, Vilapicina i la Torre Llobeta | Cadastre parcel has another house number | CL MARE DE DEU DE LES NEUS 40 BARCELONA (BARCELONA) |
| fotocasa-186013172 | Carrer Dels Garrofers, 44, Porta | Cadastre parcel has another house number | CL HORITZONTAL 13 N2-17 BARCELONA (BARCELONA) |
| fotocasa-190321008 | Plaça de Kobe, 16, La Sagrera | Cadastre parcel has another house number | CL FERRAN TURNE 4 BARCELONA (BARCELONA) |
| fotocasa-188595631 | Mérida, 9, El Bon Pastor | Cadastre parcel has another house number | PJ POSOLTEGA 1(X) BARCELONA (BARCELONA) |
| fotocasa-190315075 | Calle Sant Hipòlit, 37, Sant Andreu de Palomar | Cadastre parcel has another house number | CL SERVET 80 BARCELONA (BARCELONA) |
| fotocasa-189586069 | Travessera de Gràcia, 193, Vila de Gràcia | building already collected | 9739513DF2893H |
| fotocasa-189585917 | Travessera de Gràcia, 193, Vila de Gràcia | building already collected | 9739513DF2893H |
| fotocasa-190241582 | Carrer de Jaume Pinent, 57, Les Roquetes | building already collected | 1089123DF3818G |
| fotocasa-186013208 | Carrer Dels Garrofers, 44, Porta | Cadastre parcel has another house number | CL HORITZONTAL 13 N2-17 BARCELONA (BARCELONA) |
| fotocasa-191194555 | Carrer de la Maladeta, 108, Porta | Cadastre parcel has another house number | CL MALADETA 104 N2-108 BARCELONA (BARCELONA) |
| fotocasa-189465839 | Carrer de Jaume Pinent, 57, Les Roquetes | building already collected | 1089123DF3818G |
| fotocasa-189465819 | Carrer de Jaume Pinent, 57, Les Roquetes | building already collected | 1089123DF3818G |
| fotocasa-191193249 | Carrer de la Maladeta, 108, Porta | Cadastre parcel has another house number | CL MALADETA 104 N2-108 BARCELONA (BARCELONA) |
| fotocasa-189465738 | Carrer de Jaume Pinent, 57, Les Roquetes | building already collected | 1089123DF3818G |
| fotocasa-186013197 | Carrer Dels Garrofers, 44, Porta | Cadastre parcel has another house number | CL HORITZONTAL 13 N2-17 BARCELONA (BARCELONA) |
| fotocasa-191193154 | Carrer de la Maladeta, 108, Porta | Cadastre parcel has another house number | CL MALADETA 104 N2-108 BARCELONA (BARCELONA) |
| fotocasa-191194392 | Carrer de la Maladeta, 108, Porta | Cadastre parcel has another house number | CL MALADETA 104 N2-108 BARCELONA (BARCELONA) |
| fotocasa-191193781 | Carrer de la Maladeta, 108, Porta | Cadastre parcel has another house number | CL MALADETA 104 N2-108 BARCELONA (BARCELONA) |
| fotocasa-191194190 | Carrer de la Maladeta, 108, Porta | Cadastre parcel has another house number | CL MALADETA 104 N2-108 BARCELONA (BARCELONA) |
| fotocasa-189465786 | Carrer de Jaume Pinent, 57, Les Roquetes | building already collected | 1089123DF3818G |
| fotocasa-191194018 | Carrer de la Maladeta, 108, Porta | Cadastre parcel has another house number | CL MALADETA 104 N2-108 BARCELONA (BARCELONA) |
| fotocasa-191412043 | Carrer Dels Garrofers, 44, Porta | Cadastre parcel has another house number | CL HORITZONTAL 13 N2-17 BARCELONA (BARCELONA) |
| fotocasa-190241612 | Carrer de Jaume Pinent, 57, Les Roquetes | building already collected | 1089123DF3818G |
| fotocasa-190241604 | Carrer de Jaume Pinent, 57, Les Roquetes | building already collected | 1089123DF3818G |
| fotocasa-191412055 | Carrer Dels Garrofers, 44, Porta | Cadastre parcel has another house number | CL HORITZONTAL 13 N2-17 BARCELONA (BARCELONA) |
| fotocasa-186013203 | Carrer Dels Garrofers, 44, Porta | Cadastre parcel has another house number | CL HORITZONTAL 13 N2-17 BARCELONA (BARCELONA) |
| fotocasa-186013183 | Carrer Dels Garrofers, 44, Porta | Cadastre parcel has another house number | CL HORITZONTAL 13 N2-17 BARCELONA (BARCELONA) |
| fotocasa-188487433 | Cl Jaume Pinent 57 Barcelona (barcelona), 57, Les Roquetes | geocoder returned another street | Carrer de Jaume Pinent 57-59, Barcelona |
| fotocasa-189006321 | Carrer de Martin Luther King, 39, Sant Andreu de Palomar | building already collected | 2680605DF3828B |
| fotocasa-189006405 | Carrer de Martin Luther King, 39, Sant Andreu de Palomar | building already collected | 2680605DF3828B |
| fotocasa-189006345 | Carrer de Martin Luther King, 39, Sant Andreu de Palomar | building already collected | 2680605DF3828B |
| fotocasa-189006274 | Carrer de Martin Luther King, 39, Sant Andreu de Palomar | building already collected | 2680605DF3828B |
| fotocasa-188139648 | Carrer Carrer Alfons XII, 10, Sant Gervasi- Galvany | building already collected | 9134315DF2893C |
| fotocasa-191381797 | Passeig de Llauder, 32, Sant Pere, Sta. Caterina i la Ribera | geocoder returned another street | Passeig de Valldaura 32, Barcelona |
| fotocasa-185943816 | Ronda del Guinardó, 1, La Salut | building already collected | 9951615DF2895B |
| fotocasa-185943796 | Ronda del Guinardó, 1, La Salut | building already collected | 9951615DF2895B |
| fotocasa-189939478 | Carrer de Còrsega, 333, Vila de Gràcia | lookup error (retried on the next run) | detail page has no listing JSON |
| fotocasa-191062811 | Carrer de la Torre D'en Damians, 16, Hostafrancs | building already collected | 8510420DF2881B |
| fotocasa-190285931 | Carrer Dels Motors, 119, La Marina del Prat Vermell | building already collected | 8482383DF2788C |
| fotocasa-189895329 | Carrer Carrer Aribau, 306, Sant Gervasi- Galvany | building already collected | 8736726DF2883F |
| fotocasa-190078572 | Carrer Carrer Aribau, 306, Sant Gervasi- Galvany | building already collected | 8736726DF2883F |
| fotocasa-189690763 | Carrer de Cermeño, 11, La Barceloneta | Cadastre parcel has another house number | CL CERMEÑO 7 BARCELONA (BARCELONA) |
| fotocasa-191288459 | Carrer del Santuari, 67, El Carmel | building already collected | 9260117DF2896A |
| fotocasa-189840587 | Carrer de Los Castillejos, 371, El Baix Guinardó | building already collected | 0849217DF3804H |
| fotocasa-189840583 | Carrer de Los Castillejos, 371, El Baix Guinardó | building already collected | 0849217DF3804H |
| fotocasa-189840577 | Carrer de Los Castillejos, 371, El Baix Guinardó | building already collected | 0849217DF3804H |
| fotocasa-189840569 | Carrer de Los Castillejos, 371, El Baix Guinardó | building already collected | 0849217DF3804H |
| fotocasa-191168168 | Carrer del Comte Tallaferro, 1, Sant Andreu, 08030, Sant Andreu de Palomar | Cadastre parcel has no residential unit | CL COMTE TALLAFERRO 1 BARCELONA (BARCELONA) |
| fotocasa-191557846 | Carrer del Plom, 23, La Marina del Prat Vermell | building already collected | 8085322DF2788E |
| fotocasa-191441274 | Carrer del Plom, 23, La Marina del Prat Vermell | building already collected | 8085322DF2788E |
| fotocasa-189032576 | Calle Benedetti, 78, Sant Gervasi i la Bonanova | lookup error (retried on the next run) | HTTP 404 from ovc.catastro.meh.es |
| fotocasa-190075243 | Rambla del Carmel, 44, El Carmel | building already collected | 9665515DF2896F |
| fotocasa-191662994 | Carrer de Marceŀlí, 2, La Clota | Cadastre parcel has another house number | AV ESTATUT DE CATALUNYA 1 N2-13 BARCELONA (BARCELONA) |
| fotocasa-190038842 | Carrer de Marceŀlí, 2, La Clota | Cadastre parcel has another house number | AV ESTATUT DE CATALUNYA 1 N2-13 BARCELONA (BARCELONA) |
| fotocasa-191096166 | Carrer de Marceŀlí, 2, La Clota | Cadastre parcel has another house number | AV ESTATUT DE CATALUNYA 1 N2-13 BARCELONA (BARCELONA) |
| fotocasa-191096157 | Carrer de Marceŀlí, 2, La Clota | Cadastre parcel has another house number | AV ESTATUT DE CATALUNYA 1 N2-13 BARCELONA (BARCELONA) |
| fotocasa-188952013 | Carrer de Los Castillejos, 371, El Baix Guinardó | building already collected | 0849217DF3804H |
| fotocasa-188951952 | Carrer de Los Castillejos, 371, El Baix Guinardó | building already collected | 0849217DF3804H |
| fotocasa-188951898 | Carrer de Los Castillejos, 371, El Baix Guinardó | building already collected | 0849217DF3804H |
| fotocasa-188732355 | Carrer de Los Castillejos, 371, El Baix Guinardó | building already collected | 0849217DF3804H |
| fotocasa-188952045 | Carrer de Los Castillejos, 371, El Baix Guinardó | building already collected | 0849217DF3804H |
| fotocasa-185698402 | Rambla del Carmel, 44, El Carmel | building already collected | 9665515DF2896F |
| fotocasa-191288381 | Carrer del Santuari, 67, El Carmel | building already collected | 9260117DF2896A |
| fotocasa-191288488 | Carrer del Santuari, 67, El Carmel | building already collected | 9260117DF2896A |
| fotocasa-191288424 | Carrer del Santuari, 67, El Carmel | building already collected | 9260117DF2896A |
| fotocasa-191237921 | Carrer del Santuari, 67, El Carmel | building already collected | 9260117DF2896A |
| fotocasa-189840589 | Carrer de Los Castillejos, 371, El Baix Guinardó | building already collected | 0849217DF3804H |
| fotocasa-190979092 | Carrer Carrer Castillejos, 417, El Baix Guinardó | Cadastre parcel has another house number | RD GUINARDO 64 N2-72 BARCELONA (BARCELONA) |
| fotocasa-165601671 | Passatge de Sant Ramon Nonat, 1, La Maternitat i Sant Ramon | Cadastre parcel has no residential unit | AV SANT RAMON NONAT 1 BARCELONA (BARCELONA) |
| fotocasa-191171389 | Carrer de Violant D'hongria Reina D'aragó, 105, Sants | building already collected | 7515116DF2871F |
| fotocasa-191380788 | Carrer de la Metal·lúrgia, 34, La Marina del Prat Vermell | Cadastre parcel has another house number | CL ACER DE L' 8 PR SECTOR 6 MARINA FR-V2 BARCELONA (BARCELONA) |
| fotocasa-191533631 | Carrer de Cartagena, 255, Sagrada Família | building already collected | 1345814DF3814E |
| fotocasa-189841035 | Carrer de Viladomat, 15, Sant Antoni | building already collected | 0009304DF3800G |
| fotocasa-189841029 | Carrer de Viladomat, 15, Sant Antoni | building already collected | 0009304DF3800G |
| fotocasa-190078951 | Avinguda de Madrid, 191, Barri de les Corts | Cadastre parcel has another house number | AV MADRID 189 BARCELONA (BARCELONA) |
| fotocasa-191649305 | Carrer Creu Coberta, 111, Hostafrancs | building already collected | 8309815DF2880G |
| fotocasa-191069623 | Carrer de la Metal·lúrgia, 34, La Marina del Prat Vermell | Cadastre parcel has another house number | CL ACER DE L' 8 PR SECTOR 6 MARINA FR-V2 BARCELONA (BARCELONA) |
| fotocasa-191557872 | Carrer del Plom, 23, La Marina del Prat Vermell | building already collected | 8085322DF2788E |
| fotocasa-188941677 | Carrer de la Metal·lúrgia, 34, La Marina del Prat Vermell | Cadastre parcel has another house number | CL ACER DE L' 8 PR SECTOR 6 MARINA FR-V2 BARCELONA (BARCELONA) |
| fotocasa-191070704 | Carrer Dels Motors, 119, La Marina del Prat Vermell | building already collected | 8482383DF2788C |
| fotocasa-191062623 | Carrer de la Torre D'en Damians, 16, Hostafrancs | building already collected | 8510420DF2881B |
| fotocasa-191067790 | Carrer de la Torre D'en Damians, 16, Hostafrancs | building already collected | 8510420DF2881B |
| fotocasa-191067777 | Carrer de la Torre D'en Damians, 16, Hostafrancs | building already collected | 8510420DF2881B |
| fotocasa-191067811 | Carrer de la Torre D'en Damians, 16, Hostafrancs | building already collected | 8510420DF2881B |
| fotocasa-191171597 | Carrer de Violant D'hongria Reina D'aragó, 105, Sants | building already collected | 7515116DF2871F |
| fotocasa-191171468 | Carrer de Violant D'hongria Reina D'aragó, 105, Sants | building already collected | 7515116DF2871F |
| fotocasa-191067802 | Carrer de la Torre D'en Damians, 16, Hostafrancs | building already collected | 8510420DF2881B |
| fotocasa-191650472 | Carrer Creu Coberta, 111, Hostafrancs | building already collected | 8309815DF2880G |
| fotocasa-191650447 | Carrer Creu Coberta, 111, Hostafrancs | building already collected | 8309815DF2880G |
| fotocasa-191649412 | Carrer Creu Coberta, 111, Hostafrancs | building already collected | 8309815DF2880G |
| fotocasa-191649250 | Carrer Creu Coberta, 111, Hostafrancs | building already collected | 8309815DF2880G |
| fotocasa-191649194 | Carrer Creu Coberta, 111, Hostafrancs | building already collected | 8309815DF2880G |
| fotocasa-191171658 | Carrer de Violant D'hongria Reina D'aragó, 105, Sants | building already collected | 7515116DF2871F |
| fotocasa-191069637 | Carrer de la Metal·lúrgia, 34, La Marina del Prat Vermell | Cadastre parcel has another house number | CL ACER DE L' 8 PR SECTOR 6 MARINA FR-V2 BARCELONA (BARCELONA) |
| fotocasa-191069680 | Carrer de la Metal·lúrgia, 34, La Marina del Prat Vermell | Cadastre parcel has another house number | CL ACER DE L' 8 PR SECTOR 6 MARINA FR-V2 BARCELONA (BARCELONA) |
| fotocasa-191557860 | Carrer del Plom, 23, La Marina del Prat Vermell | building already collected | 8085322DF2788E |
| fotocasa-191530249 | Carrer del Plom, 23, La Marina del Prat Vermell | building already collected | 8085322DF2788E |
| fotocasa-191529921 | Carrer de la Metal·lúrgia, 34, La Marina del Prat Vermell | Cadastre parcel has another house number | CL ACER DE L' 8 PR SECTOR 6 MARINA FR-V2 BARCELONA (BARCELONA) |
| fotocasa-191503336 | Carrer de la Metal·lúrgia, 34, La Marina del Prat Vermell | Cadastre parcel has another house number | CL ACER DE L' 8 PR SECTOR 6 MARINA FR-V2 BARCELONA (BARCELONA) |
| fotocasa-190247869 | Carrer de la Metal·lúrgia, 34, La Marina del Prat Vermell | Cadastre parcel has another house number | CL ACER DE L' 8 PR SECTOR 6 MARINA FR-V2 BARCELONA (BARCELONA) |
| fotocasa-191649568 | Carrer Creu Coberta, 111, Hostafrancs | building already collected | 8309815DF2880G |
| fotocasa-191649464 | Carrer Creu Coberta, 111, Hostafrancs | building already collected | 8309815DF2880G |
| fotocasa-191649433 | Carrer Creu Coberta, 111, Hostafrancs | building already collected | 8309815DF2880G |
| fotocasa-191649394 | Carrer Creu Coberta, 111, Hostafrancs | building already collected | 8309815DF2880G |
| fotocasa-191649322 | Carrer Creu Coberta, 111, Hostafrancs | building already collected | 8309815DF2880G |
| fotocasa-190285642 | Carrer Dels Motors, 119, La Marina del Prat Vermell | building already collected | 8482383DF2788C |
| fotocasa-190285614 | Carrer Dels Motors, 119, La Marina del Prat Vermell | building already collected | 8482383DF2788C |
| fotocasa-190285699 | Carrer Dels Motors, 119, La Marina del Prat Vermell | building already collected | 8482383DF2788C |
| fotocasa-190285666 | Carrer Dels Motors, 119, La Marina del Prat Vermell | building already collected | 8482383DF2788C |
| fotocasa-190285904 | Carrer Dels Motors, 119, La Marina del Prat Vermell | building already collected | 8482383DF2788C |
| fotocasa-190284593 | Carrer Dels Motors, 119, La Marina del Prat Vermell | building already collected | 8482383DF2788C |
| fotocasa-190284576 | Carrer Dels Motors, 119, La Marina del Prat Vermell | building already collected | 8482383DF2788C |
| fotocasa-190284532 | Carrer Dels Motors, 119, La Marina del Prat Vermell | building already collected | 8482383DF2788C |
| fotocasa-190284353 | Carrer Dels Motors, 119, La Marina del Prat Vermell | building already collected | 8482383DF2788C |
| fotocasa-191607452 | Carretera de Sarrià a Vallvidrera, 261, Vallvidrera - Tibidabo - Les Planes | Cadastre parcel has another house number | CL MONT D'ORSA 1 BARCELONA (BARCELONA) |
| fotocasa-191543028 | Carrer D'en Serra, 15, Barri Gòtic | building already collected | 1414209DF3811C |
| fotocasa-191494497 | Passeig de la Mare de Déu del Coll, 82, El Coll | Cadastre parcel has another house number | PS MARE DE DEU DEL COLL 80 BARCELONA (BARCELONA) |
| fotocasa-191587699 |  Manila, 52, Pedralbes | Cadastre parcel has another house number | CL MANILA 46 BARCELONA (BARCELONA) |
| fotocasa-191519095 | Carrer de Palamós, 15, La Prosperitat | Cadastre parcel has another house number | CL PALAMOS 11 BARCELONA (BARCELONA) |
| fotocasa-191156589 | Carrer de Les Agudes, 24, Ciutat Meridiana | Cadastre parcel has another house number | CL AGUDES 2 BARCELONA (BARCELONA) |
| fotocasa-191329361 | Calle Agudes, 42, Ciutat Meridiana | Cadastre parcel has another house number | CL AGUDES 38 BARCELONA (BARCELONA) |
| fotocasa-191248681 | Carrer de Claramunt, 44, El Bon Pastor | Cadastre parcel has another house number | CL CLARAMUNT 42 BARCELONA (BARCELONA) |
| fotocasa-191668493 | Carrer de Mireia, 35, Trinitat Vella | lookup error (retried on the next run) | Cadastre WFS-AD returned an exception |
| fotocasa-189394172 | Carrer de Bac de Roda, 81, El Poblenou | building already collected | 3643705DF3834D |
| fotocasa-188888023 | Plaça de Llevant, 1, El Besós i el Maresme | lookup error (retried on the next run) | Cadastre WFS-AD returned an exception |
| fotocasa-188888142 | Plaça de Llevant, 1, El Besós i el Maresme | lookup error (retried on the next run) | Cadastre WFS-AD returned an exception |
| fotocasa-189394169 | Carrer de Bac de Roda, 81, El Poblenou | building already collected | 3643705DF3834D |
| fotocasa-188885673 | Plaça de Llevant, 1, El Besós i el Maresme | lookup error (retried on the next run) | Cadastre WFS-AD returned an exception |
| fotocasa-189394250 | Carrer de Bac de Roda, 81, El Poblenou | building already collected | 3643705DF3834D |
| fotocasa-189394239 | Carrer de Bac de Roda, 81, El Poblenou | building already collected | 3643705DF3834D |
| fotocasa-189394231 | Carrer de Bac de Roda, 81, El Poblenou | building already collected | 3643705DF3834D |
| fotocasa-189394224 | Carrer de Bac de Roda, 81, El Poblenou | building already collected | 3643705DF3834D |
| fotocasa-189394219 | Carrer de Bac de Roda, 81, El Poblenou | building already collected | 3643705DF3834D |
| fotocasa-189394209 | Carrer de Bac de Roda, 81, El Poblenou | building already collected | 3643705DF3834D |
| fotocasa-189394202 | Carrer de Bac de Roda, 81, El Poblenou | building already collected | 3643705DF3834D |
| fotocasa-189394189 | Carrer de Bac de Roda, 81, El Poblenou | building already collected | 3643705DF3834D |
| fotocasa-188888139 | Plaça de Llevant, 1, El Besós i el Maresme | lookup error (retried on the next run) | Cadastre WFS-AD returned an exception |
| fotocasa-188888096 | Plaça de Llevant, 1, El Besós i el Maresme | lookup error (retried on the next run) | Cadastre WFS-AD returned an exception |
| fotocasa-188888085 | Plaça de Llevant, 1, El Besós i el Maresme | lookup error (retried on the next run) | Cadastre WFS-AD returned an exception |
| fotocasa-191245707 | Plaça de Llevant, 1, El Besós i el Maresme | lookup error (retried on the next run) | Cadastre WFS-AD returned an exception |
| fotocasa-191245578 | Plaça de Llevant, 1, El Besós i el Maresme | lookup error (retried on the next run) | Cadastre WFS-AD returned an exception |
| fotocasa-188888019 | Plaça de Llevant, 1, El Besós i el Maresme | lookup error (retried on the next run) | Cadastre WFS-AD returned an exception |
| fotocasa-188888016 | Plaça de Llevant, 1, El Besós i el Maresme | lookup error (retried on the next run) | Cadastre WFS-AD returned an exception |
| fotocasa-190232768 | Carrer Carrer Aribau, 306, Sant Gervasi- Galvany | building already collected | 8736726DF2883F |
| fotocasa-190078543 | Carrer Carrer Aribau, 306, Sant Gervasi- Galvany | building already collected | 8736726DF2883F |
| fotocasa-186423392 | Carrer Dels Escudellers, 16, Barri Gòtic | building already collected | 1214702DF3811C |
| fotocasa-189644843 | Rambla de Sant Josep, 83, El Raval | lookup error (retried on the next run) | detail page has no listing JSON |
| fotocasa-191434224 | Carrer Dels Escudellers, 16, Barri Gòtic | building already collected | 1214702DF3811C |
| fotocasa-191542993 | Carrer D'en Serra, 15, Barri Gòtic | building already collected | 1414209DF3811C |
| fotocasa-191543178 | Carrer D'en Serra, 15, Barri Gòtic | building already collected | 1414209DF3811C |
| fotocasa-191543141 | Carrer D'en Serra, 15, Barri Gòtic | building already collected | 1414209DF3811C |
| fotocasa-191543102 | Carrer D'en Serra, 15, Barri Gòtic | building already collected | 1414209DF3811C |
| fotocasa-191543098 | Carrer D'en Serra, 15, Barri Gòtic | building already collected | 1414209DF3811C |
| fotocasa-191543067 | Carrer D'en Serra, 15, Barri Gòtic | building already collected | 1414209DF3811C |
| fotocasa-191543037 | Carrer D'en Serra, 15, Barri Gòtic | building already collected | 1414209DF3811C |
| fotocasa-191072242 | Carrer de Pau Ferran, 21, El Coll | Cadastre parcel has no residential unit | CL PAU FERRAN 21(B) BARCELONA (BARCELONA) |
| fotocasa-191655520 | Avinguda del Coll del Portell, 20, La Salut | Cadastre parcel has another house number | AV COLL DEL PORTELL 28 BARCELONA (BARCELONA) |
| fotocasa-190321145 | Plaça de Kobe, 16, La Sagrera | Cadastre parcel has another house number | CL FERRAN TURNE 4 BARCELONA (BARCELONA) |
| fotocasa-190285852 | Plaça del Duc de Medinaceli, 3, Barri Gòtic | Cadastre parcel has another house number | CL AMPLE 2 BARCELONA (BARCELONA) |
| fotocasa-191543016 | Carrer D'en Serra, 15, Barri Gòtic | building already collected | 1414209DF3811C |
| fotocasa-191542881 | Carrer D'en Serra, 15, Barri Gòtic | building already collected | 1414209DF3811C |
| fotocasa-191543171 | Carrer D'en Serra, 15, Barri Gòtic | building already collected | 1414209DF3811C |
| fotocasa-191542901 | Carrer D'en Serra, 15, Barri Gòtic | building already collected | 1414209DF3811C |
| fotocasa-191599923 | Carrer de Sor Eulàlia D'anzizu, 9, Pedralbes | Cadastre parcel has another house number | CL SOR EULALIA D'ANZIZU 5 N2-9 BARCELONA (BARCELONA) |
| fotocasa-190694340 | Carretera de Collblanc, 66, La Maternitat i Sant Ramon | listing is not in Barcelona | 08903 |
| fotocasa-191403443 | Gran Via de Carles III, 58b, Barri de les Corts | Cadastre parcel has another house number | CL EUGENI D'ORS 11 BARCELONA (BARCELONA) |
| fotocasa-189989983 | Carrer D' Espiell, 23, Vilapicina i la Torre Llobeta | Cadastre parcel has another house number | CL CARTELLA 156 BARCELONA (BARCELONA) |
| fotocasa-191330822 | Carrer Mare de Déu de Les Neus, 42, Vilapicina i la Torre Llobeta | Cadastre parcel has another house number | CL MARE DE DEU DE LES NEUS 40 BARCELONA (BARCELONA) |
| fotocasa-191559808 | Calle Vall D´ordesa, 10, El Turó de la Peira | Cadastre parcel has another house number | CL VALL D'ORDESA 8 BARCELONA (BARCELONA) |
| fotocasa-191445449 | Calle Cartella, 172, Vilapicina i la Torre Llobeta | Cadastre parcel has another house number | CL CARTELLA 164 N2-164 BARCELONA (BARCELONA) |
| fotocasa-191690542 | D'argullós, 18, La Prosperitat | geocoder returned another house number | Carrer d'Argullós 16-42, Barcelona |
| fotocasa-189896787 |  Llevant, 1, El Besós i el Maresme | lookup error (retried on the next run) | Cadastre WFS-AD returned an exception |
| fotocasa-189895649 |  Llevant , 1, El Besós i el Maresme | lookup error (retried on the next run) | Cadastre WFS-AD returned an exception |
| fotocasa-189951448 |  Llevant, 1, El Besós i el Maresme | lookup error (retried on the next run) | Cadastre WFS-AD returned an exception |
| fotocasa-189330273 | Passeig de Garcia Fària, 81, Diagonal Mar i el Front Marítim del Poblenou | Cadastre parcel has another house number | PS GARCIA FARIA 79 BARCELONA (BARCELONA) |
| fotocasa-191433659 | Avinguda del Coll del Portell, 90, La Salut | Cadastre parcel has another house number | AV COLL DEL PORTELL 88 BARCELONA (BARCELONA) |
| fotocasa-191421384 | Carrer Carrer Sant Francesc Xavier, 72, La Prosperitat | building already collected | 1580422DF3818B |
| fotocasa-191351052 | Carrer de Sant Hipòlit, 37, Sant Andreu de Palomar | Cadastre parcel has another house number | CL SERVET 80 BARCELONA (BARCELONA) |
| fotocasa-191592798 | Carrer D'ausona, 70, Trinitat Vella | Cadastre parcel has another house number | CL TURO DE LA TRINITAT 109 BARCELONA (BARCELONA) |
| fotocasa-187862093 | Freser, 180, El Camp de l'Arpa del Clot | Cadastre parcel has no residential unit | CL FRESER 180 BARCELONA (BARCELONA) |
| fotocasa-191584689 | Carrer de Narbona, 12, El Besós i el Maresme | Cadastre parcel has another house number | CL NARBONA 2 BARCELONA (BARCELONA) |
| fotocasa-191554852 | Carrer de la Selva de Mar, 36, Diagonal Mar i el Front Marítim del Poblenou | geocoder returned another house number | Carrer de la Selva de Mar 34-42, Barcelona |
| fotocasa-191157797 | Plaça de Catalunya, 22, Barri Gòtic | Cadastre parcel has another house number | PZ CATALUNYA 21 BARCELONA (BARCELONA) |
| fotocasa-188397761 | Calle Gomis, 60, Vallcarca i els Penitents | Cadastre parcel has another house number | CL GOMIS 58 BARCELONA (BARCELONA) |
| fotocasa-189200406 | Carrer de Móra la Nova, 7, El Coll | lookup error (retried on the next run) | detail page has no listing JSON |
| fotocasa-191308165 | Passeig de Santa Coloma, 2, Sant Andreu de Palomar | Cadastre parcel has another house number | AV MERIDIANA 600 BARCELONA (BARCELONA) |
| fotocasa-189578805 | Passeig Garcia Faria, 57, Diagonal Mar i el Front Marítim del Poblenou | Cadastre parcel has another house number | CL JOSEP FERRATER I MORA 8 N2-10 BARCELONA (BARCELONA) |
| fotocasa-191103466 | Passatge de Còrsega, 16, El Camp de l'Arpa del Clot | Cadastre parcel has no residential unit | PJ CORSEGA 16 BARCELONA (BARCELONA) |
| fotocasa-186014526 | Passeig de Garcia Fària, 81, Diagonal Mar i el Front Marítim del Poblenou | Cadastre parcel has another house number | PS GARCIA FARIA 79 BARCELONA (BARCELONA) |
| fotocasa-191255760 | Carrer de Constantinoble, 6, El Besós i el Maresme | Cadastre parcel has another house number | CL CONSTANTINOBLE 2 BARCELONA (BARCELONA) |
| fotocasa-190083296 | Carrer de Buenaventura Muñoz, 11, El Parc i la Llacuna del Poblenou | Cadastre parcel has another house number | CL BUENAVENTURA MUÑOZ 7 BARCELONA (BARCELONA) |
| fotocasa-188944446 | Carrer Emilia Coranty, 40i, Provençals del Poblenou | geocoder found no match |  |
| fotocasa-186468810 | Calle Energia, 4, La Marina del Port | Cadastre parcel has another house number | CL ALTS FORNS 41 BARCELONA (BARCELONA) |
| fotocasa-187733699 | Carrer de Teodor Llorente, 19, El Guinardó | building already collected | 1557303DF3815H |
| fotocasa-191239864 | Carrer del Foc Follet, 68, El Bon Pastor | lookup error (retried on the next run) | Cadastre WFS-AD returned an exception |
| fotocasa-190937287 | Carrer de Marià Aguiló, 10, El Poblenou | Cadastre parcel has another house number | PJ BOSCH I LABRUS 7 BARCELONA (BARCELONA) |
| fotocasa-191215395 | Carretera de L'església, 2, Vallvidrera - Tibidabo - Les Planes | Cadastre parcel has another house number | CL ALBERES 5 BARCELONA (BARCELONA) |
