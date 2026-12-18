#!/bin/sh
# sh runs/r5-eval.sh <label> <base-label>: build, fill the cache gently, re-run clean, compare. Overpass is unreachable: left out.
cd "$(dirname "$0")/.." || exit 1
npm run build >/dev/null || exit 1
export HTTP_CACHE_DIR=/workspace/r5-http-cache HTTP_CACHE_MODE=mixed
run() { # <out-suffix> <hab shards> <pisos shards>
  node runs/r5-bench.mjs fixtures/habitaclia.train.json runs/r5-$label-hab$1.json $2 &
  node runs/r5-bench.mjs fixtures/benchmark.train.json runs/r5-$label-pisos$1.json $3 &
  wait
}
label=$1; base=$2
echo "-- fill"; HTTP_CACHE_MIXED_HOSTS=cadastre,geoserveis.icgc.cat,opendata-ajuntament.barcelona.cat,analisi.transparenciacatalunya.cat,nominatim.openstreetmap.org run -fill 4 2
echo "-- clean"; run "" 12 6
rm runs/r5-$label-hab-fill.json runs/r5-$label-pisos-fill.json
for s in hab pisos; do echo "== $s"; node runs/r5-cmp.mjs runs/r5-$base-$s.json runs/r5-$label-$s.json; done
