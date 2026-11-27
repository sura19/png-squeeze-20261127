# PNG Squeeze — Lossless PNG Compressor

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/sura19/png-squeeze-20261127/rank.svg)](https://make.fun/leaderboard/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A Node 22 (stdlib-only) program that re-encodes 1280×720 screenshots as the
smallest possible lossless PNG, for the make.fun bounty
[png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127).

## How it works

Four layers, each picked by real compression measurements rather than guesses:

1. **Colour-type reduction** — palette (≤256 RGBA colours, two orderings,
   transparent entries first so tRNS stays short), grey, grey+alpha, RGB,
   plus a single-colour tRNS when the image is opaque except for one
   transparent value.
2. **Per-row filtering** — each scanline picks the best of None/Sub/Up/
   Average/Paeth, chosen by brute force: every row is tried and compressed
   with zlib level 6 using the previous 32 KiB as dictionary.
3. **DEFLATE selection** — the best candidate is re-compressed at level 9
   default, level 9 filtered, and level 6; the smallest wins.
4. **Stream splitting** — the winning stream is split into 8 parts, each
   re-compressed with the best setting using the previous part as dictionary,
   then joined into a single zlib stream (one header + adler32, verified by
   re-inflating before use).

The program is fully deterministic (same bytes on every run), uses no
network, and reads no clock, date, or randomness. Any image it cannot
process is copied through unchanged, so every instance is always answered.

## Results (kit practice set, 8 instances)

| instance | theme | baseline (bytes) | this program (bytes) | ratio |
|---|---|---|---|---|
| i001 | flat | 25,099 | 12,388 | 0.49 |
| i002 | rich | 59,994 | 51,211 | 0.85 |
| i003 | alpha | 107,297 | 104,903 | 0.98 |
| i004 | grey | 159,860 | 105,412 | 0.66 |
| i005 | flat | 30,157 | 16,418 | 0.54 |
| i006 | rich | 203,550 | 177,433 | 0.87 |
| i007 | alpha | 78,176 | 60,538 | 0.77 |
| i008 | grey | 44,018 | 24,495 | 0.56 |

Kit score: **711,408 vs the house baseline's 420,399 (+69%)**. All 8
instances are pixel-exact lossless, and the full set runs in ~16 seconds
(limit: 60 s). On a fresh set generated from the kit's generator with
different seeds the margin was even larger (+81%).

## Usage

```sh
node main.ts
```

Reads every `/input/<id>/image.png` and writes the compressed result to
`/output/<id>/image.png` (creating each output directory). The input and
output roots can be overridden with `MAKEFUN_INPUT_DIR` and
`MAKEFUN_OUTPUT_DIR`.
