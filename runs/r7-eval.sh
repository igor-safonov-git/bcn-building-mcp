#!/bin/sh
# sh runs/r7-eval.sh <label> <base-label>: run the three train splits and compare each with the base run.
cd "$(dirname "$0")/.." || exit 1
sh runs/r7-run.sh "$1" $3 | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{for(const l of s.trim().split("\n").filter(Boolean)){const j=JSON.parse(l);console.log(j.file.replace("fixtures/","").padEnd(24),`n=${j.cases} err=${j.errors} top1/3/5/10 ${j.top1}/${j.top3}/${j.top5}/${j.top10} top3addr ${j.top3SameAddress} mrr ${j.mrr} examined ${j.examined} wrongHigh ${j.wrongHighAnyRank} high ${j.high} live ${j.replay.liveFetches} refused ${j.replay.cacheMissErrors}`)}})'
for s in hab pisos idea; do echo "== $s"; node runs/r5-cmp.mjs runs/r7-$2-$s.json runs/r7-$1-$s.json | grep -v "NEW MISS"; done
