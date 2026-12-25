#!/bin/bash
# run.sh <clone of game-data-api that has the commits> <head sha> [main sha]
# Compares main, 7a904b1e, the head and a test merge on synthetic data only. No live calls. Needs Node and npm, runs 6 tests at once.
# Exit 0 pass, 1 the head or the merge misbehaves, anything else means the evidence is not complete. See README.md.
set -euo pipefail
K=$(cd "$(dirname "$0")" && pwd); R=$(realpath "$1"); H=$2; M=${3:-3271beaa884e33e4ac72b12b32a280aafb5d1f3c}; W=$(mktemp -d); echo "work $W head $H main $M"
G="git -c user.name=rr -c user.email=rr@invalid -c core.hooksPath=/dev/null"
git clone -q --no-checkout "$R" $W/c; cd $W/c; git fetch -q "$R" $H $M 7a904b1e536003758c8ba6872e1cc2222102bbb0
$G checkout -q --detach $M; $G merge -q --no-edit $H; MG=$(git rev-parse HEAD)
for p in main:$M prev:7a904b1e536003758c8ba6872e1cc2222102bbb0 head:$H merge:$MG; do git archive --prefix=${p%%:*}/ ${p#*:} | tar x -C $W; done
cd $W; mkdir logs; (cd head; npm ci --ignore-scripts --no-audit --no-fund >/dev/null; node node_modules/workerd/install.js)
for t in main prev merge; do cmp head/package-lock.json $t/package-lock.json; cp -al head/node_modules $t/node_modules; done; echo "ready after ${SECONDS}s"
for t in main prev head merge; do mkdir -p $t/test/rr; cp $K/rr/*.ts $t/test/rr/; done
one() { (cd $2 && nice npx vitest run --silent=false test/rr/$1.test.ts > ../logs/$1-$2.raw 2>&1) || echo "RUN FAILED $1 $2"; sed 's/\x1b\[[0-9;]*m//g' logs/$1-$2.raw | grep -ho 'RR|.*' > logs/$1-$2.txt || echo "NO ROWS $1 $2"; }
export -f one
for f in refull remixed renone page; do for t in main prev head merge; do echo $f $t; done; done | xargs -P 6 -L 1 bash -c 'one $0 $1' | tee logs/failed
[ ! -s logs/failed ] || exit 2
echo "tests done after ${SECONDS}s"
echo "logs $W/logs"; bash $K/score.sh $W/logs
