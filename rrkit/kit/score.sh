#!/bin/bash
# score.sh <logs dir>  Exit 0 only if both checks pass, 2 if either has incomplete evidence, else 1.
K=$(cd "$(dirname "$0")" && pwd)
python3 -I $K/check90.py "$1" $K/saved; a=$?; echo; python3 -I $K/checkpage.py "$1" $K/saved; b=$?
echo "106 and catalogues exit $a, pages and parents exit $b"
[ $a = 0 ] && [ $b = 0 ] && exit 0
[ $a -le 1 ] && [ $b -le 1 ] && exit 1
exit 2
