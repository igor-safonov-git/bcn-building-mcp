#!/bin/sh
# sh runs/r7-run.sh <label> [live]: build, run the three train splits against the replay cache, write runs/r7-<label>-{hab,pisos,idea}.json.
# Default: the Cadastre is never contacted (a missing answer counts as a failed lookup); every other host may answer live and is
# recorded. "live": the Cadastre may answer too, one split after the other in a single process, one request per 1.8 s
# (2,000 an hour). The Cadastre has an hourly request limit ("Ha superado el limite de peticiones por hora", HTTP 403): a fill
# with seven processes at 2.5 requests/s each ran into it after about 7,000 requests. A run stops asking at the first 403.
cd "$(dirname "$0")/.." || exit 1
npm run build >/dev/null || exit 1
export HTTP_CACHE_DIR="${HTTP_CACHE_DIR:-$HOME/Code/bcn-http-cache}" HTTP_CACHE_MODE=mixed
label=$1
OTHERS=geoserveis.icgc.cat,eines.icgc.cat,opendata-ajuntament.barcelona.cat,analisi.transparenciacatalunya.cat,nominatim.openstreetmap.org,overpass-api.de
if [ "$2" = live ]; then
  export HTTP_CACHE_MIXED_HOSTS=all R7_CADASTRE_GAP_MS="${R7_CADASTRE_GAP_MS:-1800}"
  node runs/r7-bench.mjs fixtures/idealista.r7-train.json runs/r7-$label-idea.json 1
  node runs/r7-bench.mjs fixtures/habitaclia.train.json runs/r7-$label-hab.json 1
  node runs/r7-bench.mjs fixtures/benchmark.train.json runs/r7-$label-pisos.json 1
else
  export HTTP_CACHE_MIXED_HOSTS=$OTHERS
  node runs/r7-bench.mjs fixtures/habitaclia.train.json runs/r7-$label-hab.json 8 &
  node runs/r7-bench.mjs fixtures/benchmark.train.json runs/r7-$label-pisos.json 4 &
  node runs/r7-bench.mjs fixtures/idealista.r7-train.json runs/r7-$label-idea.json 4 &
  wait
fi
