# toto.sg

Unofficial Singapore TOTO statistics: the latest result, the full draw archive, number stats, a ranked strategy league scored against random picks, and a 7×7 heat board with a System 6/7/8 play slip.

Pure static Vite SPA + precomputed JSON. All heavy computation (parsing, analysis, league scoring) runs offline; the client only renders. The deployed container runs a tiny zero-dep Node server (`server.mjs`) that serves the SPA and one live endpoint, `/api/latest`, which keeps the latest draw's number, date and balls fresh on the home page between rebuilds.

## The four surfaces

| Route         | Surface | What it is                                                                                                 |
| ------------- | ------- | ---------------------------------------------------------------------------------------------------------- |
| `/`           | Monitor | Latest draw (number, date and its six numbers marked on the board), next-draw countdown, top strategies, 6-lens `NumberBoard` (All time, Last 50, 10-Draw Surge, Skip/Due, RSI-14, Bot Votes), and System 6/7/8 play slip |
| `/history`    | Explore | Searchable, paginated archive of every draw with regime filters, expanded draw anatomy (cage metrics, carry-over lag) |
| `/insights`   | Learn   | 128 panels across 11 galleries: the numbers, correlations & lag, the lines, folklore & sequences, the cage, indicators & oscillators (RSI, MACD, Bollinger, Hurst, Entropy, CUSUM, Kaplan-Meier), Togel, Mark Six & almanac, forensics & randomness, sequence blueprint & covering, order geometry & additive structure (Mahalanobis order statistics, gap curvature, Sidon sumsets, playslip MST, coprimality, cyclic Z49 arcs, recursive sets), and sequence dynamics & point processes (Wasserstein transport, Lempel-Ziv complexity, spectral periodograms, Hawkes intensity, recurrence quantification, union depletion, permutation entropy, Jensen-Shannon turnover) — with viewport-lazy section mounting |
| `/strategies` | Compare | the league table `npm run league` keeps — rows at or above the quickpick baseline whose last prize is within 50 draws of the next one — with search, type filter, sorting (Score, Prizes, Hot), current-pick shape and ball-form diagnostics, chance nulls beside every metric, and the cross-panel showcase: the ten multi-panel selection rules, the Insights panels behind each, and the live row each one produces. Every card also carries two facts the build computes from the archive and `npm run verify:data` re-derives: a "why these six" line for the current pick (carry from the last draw, sum against the most common band, odd/low split, longest run, longest wait) and the results since draw #4233 — prize folds and numbers matched over the most recent graded draws, with the chance expectation beside it |

Design language: a dark-first mission-control console — canvas `#041018`, panel surfaces `#07202C`, 1px teal hairlines `#124155`, one signal colour (teal `#2EE6C5`, `#0F9D8A` in light mode) with cyan `#35D6FF` as the second data hue, gold for the jackpot, and a cold→hot ramp for the heat board. Type is Sora for display, DM Sans for body, mono for labels and figures. The console is dark by default; the header toggle pins light (`data-theme`).

## Quickstart

```bash
npm install
npm run refresh      # fetch + parse all draws, write public/data/draws.json + analysis.json
npm run verify:data  # check every artifact against the contract the UI expects
npm run dev          # http://localhost:5173
npm run build        # typecheck + production build to dist/
```

Node ≥ 18 required. `npm run refresh` is idempotent: it keeps `public/data/draws.json`, fetches only missing draws (rate-limited at 1.2 s), then refreshes the 6 latest draws from the official fragment and regenerates `analysis.json`.

## Data artifacts

| File                                | Produced by         | Shape                                                                     |
| ----------------------------------- | ------------------- | ------------------------------------------------------------------------- |
| `public/data/draws.json`            | `npm run refresh`   | the whole archive, #2341 to the latest draw, with prize tables where available |
| `public/data/analysis.json`         | `npm run refresh`   | 6/49-era statistics (coverage, frequency, hot/cold, sums, pairs, weekday) |
| `public/data/strategies.json`       | `npm run league`    | the ranked strategy league + a `meta` block (folds, chance nulls, families) |
| `public/data/prize-events.json`     | `npm run league`    | the prize-hit ledger — per strategy, every prize fold (draw, date, tier, line); the tier tiles expand into it |
| `public/data/cross-panel-playbook.json` | `npm run league` | the evidence behind the cross-panel family — the rule, the Insights panels it reads, the source document's example line and the live row |
| `data/league-cache.json`             | `npm run league`    | per-(strategy, draw) fold evaluations with rolling prefix-hash validation, plus each strategy's current pick keyed on the hash of the whole archive |

**The exact null tables are computed offline.** Every empirical statistic in the two deep sequence galleries (10. Order geometry, 11. Sequence dynamics) is paired with the exact null over all `C(49,6) = 13,983,816` possible lines. That enumeration is far too heavy for a browser, so `npm run nulls` (`make nulls`) computes it once and embeds the result in `src/lib/insights-sequence-dynamics.ts`; `npm run verify:nulls` (`make verify-nulls`) re-derives the nulls from the archive and fails the build if any of them drifted — including the guard that the order-statistic Mahalanobis distance averages `6.0` over the archive, the chi-square(6) null. `make deploy` runs both steps first, so the embedded tables can never drift from the code that generates them.

`strategies.json` is a **committed league artifact**: it is fully rebuilt by `npm run league` from `draws.json` alone — nothing is carried over from a previous artifact, so every row is reproducible from source. Fold evaluations are cached in `data/league-cache.json` (a committed artifact, never served): each fold is keyed by (strategy, draw) and validated against a rolling SHA-256 prefix hash of the archive through that fold's own draw (the entry stores the grade against that draw, so a correction to it must invalidate the fold), so a rerun recomputes only new folds — an appended draw costs exactly one fold per strategy, and an edit inside the archive invalidates precisely the folds whose history changed. The current pick of each strategy is cached against the hash of the whole archive, so it is recomputed whenever the archive changes. `npm run verify:data` checks every artifact — draw ordering (ids and dates), number ranges, additional never among the winners, analysis sections, and the league contract (unique ids/names/descriptions, no payout families, all metric fields present and non-null including `recent12`/`score`/`twoPlusDraws`, ranks a permutation, chance nulls equal the hypergeometric constants, every table row's `currentPick` equal to what its rule produces for the next draw when recomputed from `draws.json` through `scripts/lib/league-specs.mjs` — the only lines taken from the cache are the next-draw lines the build recorded for the rules declared non-reproducible across processes in `scripts/verify-data.mjs`, which stand in for their cache-free ones) — and exits non-zero on drift. There is no CI workflow — nothing reruns the league on a push. The gate is `npm run verify:data`: `make deploy` runs it after rebuilding the league and before the image is built, and the automated post-draw update behind the `data: post-draw site update (auto)` commits runs it before anything is committed or shipped, so a hand-edited or corrupted artifact fails the deploy instead of shipping.

Strategy league semantics — the contract every row satisfies:
- **Real data only.** Every score is computed from the archived Singapore Pools draws in `draws.json`.
- **No lookahead.** Each fold regenerates the line from strictly earlier draws; no fixed line is ever graded against a window it was curated from.
- **Reproducible.** Rules draw randomness only from `rngFor(id, drawNo)` (mulberry32 seeded by FNV-1a of `id:draw`), so reruns are byte-identical apart from `meta.generatedAt`.
- **Expanding window.** Every 6/49-era draw after a 50-draw warm-up is a fold (`meta.folds` in `strategies.json` carries the count, which grows with every draw) — the full era, never a trailing slice. The warm-up only gives the 50-draw velocity and Bollinger-20 windows their minimum history.
- **Match count is the goal.** No payout or prize-sharing strategies: rows exist to match numbers, not to dodge co-winners. Prize **money** never enters the league — no profit, stake or share metric anywhere; a hit is a hit whatever it paid.
- **Every metric renders with its chance null.** `totalHits` counts matched numbers (chance 73.5 per 100 draws, 0.7347 per draw); `twoPlusDraws` is the hit rate — draws where at least two numbers matched, because a lone 1-number match is chance noise (chance 15.1 per 100 draws); `totalPrizes` counts prize draws, i.e. 3+ matched (chance 1.86 per 100); `weightedPrizes` is the score itself — prize points, where each prize draw earns its tier's weight on the fixed ladder `TIER_WEIGHTS`: G7 1, G6 2, G5 3, G4 4, G3 5, G2 8, G1 13 (chance 2.19 prize points per 100 draws); `bestGroup` records the best tier hit; `recent12` is the total matched over the last 12 folds (chance ≈ 8.8); `score` equals `weightedPrizes` — the prize points alone, nothing else moves it. `score100` log-scales the raw points against the theoretical ceiling (every fold a Group 1 — `meta.folds` × 13), never against the current leader: 100 is the perfect league. The site displays the raw `score`, not `score100`.

The rule families live in `scripts/lib/` and are registered in `scripts/lib/families.mjs` (`BASE_FAMILIES` for phase 1, `PHASE2_FAMILIES` for the rules that read the league's own fold vote) — that registry, not this paragraph, is the list of families and rules. Adding a family is exactly three touches: create `scripts/lib/<x>-rules.mjs`, add one import, add one entry to `BASE_FAMILIES` or `PHASE2_FAMILIES` (`npm run league:new <family>` makes all three for a new phase-1 family). The shared walk-forward evaluator and chance constants are `scripts/lib/league-eval.mjs`; the spec assembly the league build and `npm run verify:data` both use is `scripts/lib/league-specs.mjs`; `scripts/league-build.mjs` rebuilds the whole league in one pass.

**The cross-panel family.** Ten strategies that fuse two or more Insights panels into one line — a structural property of the cage (span, playslip geometry, prime/composite quota, digit pool, weekday regime) plus how the balls are selected (velocity, gap, skip, the league's own vote). Each is re-encoded as the *rule* its source described, never as a fixed line, so it is graded on the same footing as every other row. Two are deliberate inverses of a built-in rule — the contrarian strategy fades the vote that `consensusStack` chases, and the climax-fade strategy fades the burst the Momentum family buys — and the hollow-middle barbell is the repair the source proposed for `portfolioHighSix` and `medianLadder`. The league evaluates in **two phases** so the vote the contrarian rule fades is real: every base rule's fold line is known before the cross-panel family runs, and the consensus is recomputed per fold. `cross-panel-playbook.json` documents the ten rules — the panels each reads, the source document's example line (labelled, never graded) and the live row — and `npm run verify:data` fails the build if it carries a payout claim, because the artifact documents selection rules only.

## Data sources
- **Historical seed (2008 → 2022)**: [Aloysius-JW/Singapore-ToTo-analysis](https://github.com/Aloysius-JW/Singapore-ToTo-analysis) CSV, draws 2341–3766.
- **Per-draw backfill + live fragment**: [Singapore Pools](https://www.singaporepools.com.sg) (official results pages). Data © Singapore Pools. Reprinted for personal, non-commercial use only.

Analysis and strategy stats use the **6/49 era only** (draws since 9 Oct 2014); the history page shows the full archive back to 2008.

## The number board & play slip

`/` carries a 7×7 board of every number from 1 to 49 with 6 interactive lenses:
- **All time**: 6/49-era frequency from `analysis.json`
- **Last 50**: Trailing 50-draw frequency
- **10-Draw Surge**: Short-term momentum z-score
- **Skip / Due**: Current unhit gap vs the average cycle (49/6, about 8.2 draws)
- **RSI-14**: 14-draw Relative Strength Index
- **Bot Votes**: Consensus selections across every active league strategy

The play slip above the board supports **System 6, 7 and 8** lines:
- Line sizes: `Ordinary` (6 numbers), `System 7` and `System 8`.
- One shared line: tapping a number on the board adds, removes or swaps it in the slip, and each slip ball wears the active lens's heat tint.
- `Quick pick` loads the current pick of a randomly chosen league strategy, extended with random balls on System 7/8, and names the strategy it came from.

## Deploy

Self-hosted via Docker — `make deploy` regenerates the league, verifies the data, builds, pushes the `ghcr.io/4rankng/toto.sg:main` image, restarts the `toto-web` container on the server, and smoke-tests the live endpoints. Live at **https://toto.tingting.vip**; `make check` runs the live checks on its own.

The home page calls `/api/latest` (served by `server.mjs` in the container) on load. If the endpoint is unavailable it silently falls back to the bundled data, so the site works as pure static hosting too.

## Scope & disclaimer

Unofficial — not affiliated with Singapore Pools. For entertainment and analysis only, 18+.

TOTO draws are independent, identically distributed and uniform over 1–49. Every line carries the same 1-in-13,983,816 chance of Group 1 — including every strategy in the league. The league scores how each rule has walked forward against the chance baseline; it is **not** predictive power, and a high score describes what already happened rather than forecasting what will.
