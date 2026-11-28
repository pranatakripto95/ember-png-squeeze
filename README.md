[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/pranatakripto95/ember-png-squeeze/rank.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/pranatakripto95/ember-png-squeeze/reward.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127)

# Ember PNG Squeeze

Lossless PNG re-encoder for the make.fun png-squeeze-01 bounty: it reads each
1280x720 RGBA screenshot from `/input/<id>/image.png` and writes the same
pixels back as the smallest PNG it can find — palette / grey / grey+alpha /
RGB / RGBA forms, a tRNS key when the image has a single fully-transparent
value, per-row filter choice (fixed, minimum-sum, fewest-distinct-pairs, and
per-row brute force weighed by zlib), screened at zlib level 6 and finally
re-compressed with the best of several zlib level-9 settings (and, in the
final version, its own optimal-parsing DEFLATE encoder).

`main.ts` (Node 22, builtins only, deterministic) writes
`/output/<id>/image.png` for every instance of a set in one run.
