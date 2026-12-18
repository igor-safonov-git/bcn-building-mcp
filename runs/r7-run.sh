#!/bin/sh
# sh runs/r7-run.sh <label> [fill]: build, run the three train splits against the replay cache, write runs/r7-<label>-{hab,pisos,idea}.json.
# "fill" lets every host go live (few shards, paced) and records the answers; without it only missing Cadastre answers go live.
cd "$(dirname "$0")/.." || exit 1
npm run build >/dev/null || exit 1
export HTTP_CACHE_DIR="${HTTP_CACHE_DIR:-$HOME/Code/bcn-http-cache}" HTTP_CACHE_MODE=mixed
label=$1
# Every host may answer live (and is recorded): a change that examines other parcels asks new questions of every source.
export HTTP_CACHE_MIXED_HOSTS=all
if [ "$2" = fill ]; then H=3; P=2; I=2; else H=8; P=4; I=4; fi
node runs/r7-bench.mjs fixtures/habitaclia.train.json runs/r7-$label-hab.json $H &
node runs/r7-bench.mjs fixtures/benchmark.train.json runs/r7-$label-pisos.json $P &
node runs/r7-bench.mjs fixtures/idealista.train.json runs/r7-$label-idea.json $I &
wait
