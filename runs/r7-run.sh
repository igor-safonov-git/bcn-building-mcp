#!/bin/sh
# sh runs/r7-run.sh <label> [live]: build, run the three train splits against the replay cache, write runs/r7-<label>-{hab,pisos,idea}.json.
# Default: the Cadastre is never contacted (a missing answer counts as a failed lookup); every other host may answer live and is
# recorded. "live": the Cadastre may answer too, one split after the other in a single process, i.e. at most 2.5 requests/s.
# The Cadastre answers HTTP 403 for a while after roughly 7,000 requests in half an hour: never run "live" with several shards.
cd "$(dirname "$0")/.." || exit 1
npm run build >/dev/null || exit 1
export HTTP_CACHE_DIR="${HTTP_CACHE_DIR:-$HOME/Code/bcn-http-cache}" HTTP_CACHE_MODE=mixed
label=$1
OTHERS=geoserveis.icgc.cat,eines.icgc.cat,opendata-ajuntament.barcelona.cat,analisi.transparenciacatalunya.cat,nominatim.openstreetmap.org,overpass-api.de
if [ "$2" = live ]; then
  export HTTP_CACHE_MIXED_HOSTS=all
  node runs/r7-bench.mjs fixtures/idealista.train.json runs/r7-$label-idea.json 1
  node runs/r7-bench.mjs fixtures/habitaclia.train.json runs/r7-$label-hab.json 1
  node runs/r7-bench.mjs fixtures/benchmark.train.json runs/r7-$label-pisos.json 1
else
  export HTTP_CACHE_MIXED_HOSTS=$OTHERS
  node runs/r7-bench.mjs fixtures/habitaclia.train.json runs/r7-$label-hab.json 8 &
  node runs/r7-bench.mjs fixtures/benchmark.train.json runs/r7-$label-pisos.json 4 &
  node runs/r7-bench.mjs fixtures/idealista.train.json runs/r7-$label-idea.json 4 &
  wait
fi
