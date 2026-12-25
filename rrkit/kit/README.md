# Recheck for game-data-api #390

`run.sh <clone with the commits> <head sha> [main sha]` builds main, `7a904b1e`, the head and a test merge, runs the synthetic products offline and scores them. `score.sh <logs>` scores kept logs again. `selftest.py <logs>` breaks copies of the logs and expects each break to be caught. It needs logs whose `check90.py` passes.

Exit 0 is a pass. Exit 1 means the head or the test merge misbehaves. Any other exit means that the evidence is incomplete and says nothing about the head.

- `check90.py` fails on any link or review at any of five steps among the 106 conflicts, on a lost link of a product without a parent, on a new wrong link and on any difference between head and test merge. This covers three catalogues.
- `checkpage.py` lists all 230 rows that have to be there. 40 must have no link and no review, 43 must link, and 147 are for information.
- Main `3271beaa` and `7a904b1e` have to repeat pinned results. If main moves and its matching changes, the kit stops with exit 2 until someone checks and pins the new results.
- Links that main has and the head loses next to a parent are printed and do not fail the run. A person has to judge them.
