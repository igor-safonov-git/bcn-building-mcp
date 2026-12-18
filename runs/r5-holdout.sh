#!/bin/sh
# The single holdout evaluation. Baseline = a worktree of 614dc13 at /workspace/r5-base-wt (with this runner copied in),
# final = this checkout. A fill pass records what is missing (all hosts), then a clean mixed-mode pass gives the numbers.
FINAL=/workspace/bcn-building-mcp
BASE=/workspace/r5-base-wt
export HTTP_CACHE_DIR=/workspace/r5-http-cache HTTP_CACHE_MODE=mixed
run() { # <repo> <label> <hab shards> <pisos shards>
  cd "$1" || exit 1
  node runs/r5-bench.mjs fixtures/habitaclia.holdout.json "$FINAL/runs/r5-holdout-$2-hab.json" $3 &
  node runs/r5-bench.mjs fixtures/benchmark.holdout.json "$FINAL/runs/r5-holdout-$2-pisos.json" $4 &
  wait
}
echo "-- fill base";  HTTP_CACHE_MIXED_HOSTS=all run $BASE base 2 1
echo "-- fill final"; HTTP_CACHE_MIXED_HOSTS=all run $FINAL final 2 1
for f in $FINAL/runs/r5-holdout-*.json; do mv "$f" "${f%.json}.fill.json"; done
echo "-- clean base";  run $BASE base 8 4
echo "-- clean final"; run $FINAL final 8 4
