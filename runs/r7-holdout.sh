#!/bin/sh
# sh runs/r7-holdout.sh <final|base> [live]: the holdout splits for one build. base = a worktree of 83e7a96 at ../bcn-r7-base
# (with this round's runner and the Idealista split copied in), final = this checkout. Results: runs/r7-holdout-<build>-*.json.
# "live" lets the Cadastre answer (one process, paced); without it only recorded Cadastre answers are used.
HERE="$(cd "$(dirname "$0")/.." && pwd)"
case "$1" in base) REPO="$HERE/../bcn-r7-base";; final) REPO="$HERE";; *) echo "final or base"; exit 1;; esac
cd "$REPO" || exit 1
npm run build >/dev/null || exit 1
export HTTP_CACHE_DIR="${HTTP_CACHE_DIR:-$HOME/Code/bcn-http-cache}" HTTP_CACHE_MODE=mixed
if [ "$2" = live ]; then export HTTP_CACHE_MIXED_HOSTS=all R7_CADASTRE_GAP_MS="${R7_CADASTRE_GAP_MS:-1800}"; N=1
else export HTTP_CACHE_MIXED_HOSTS=geoserveis.icgc.cat,eines.icgc.cat,opendata-ajuntament.barcelona.cat,analisi.transparenciacatalunya.cat,nominatim.openstreetmap.org,overpass-api.de; N=6; fi
for s in idealista:idea habitaclia:hab benchmark:pisos; do
  node runs/r7-bench.mjs "fixtures/${s%%:*}.holdout.json" "$HERE/runs/r7-holdout-$1-${s##*:}.json" $N
done
