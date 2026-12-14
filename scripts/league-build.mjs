// toto.sg — rebuild the ENTIRE strategy league from the real draw archive.
// `npm run league`. The league contract:
//
//   REAL DATA ONLY   every score is computed from public/data/draws.json,
//                    the verified Singapore Pools archive.
//   NO LOOKAHEAD     every line is regenerated per fold from strictly earlier
//                    draws; no fixed line is ever applied to a whole window.
//   EXPANDING WINDOW every 6/49-era draw after a 50-draw warm-up is a fold;
//                    the window grows with every new draw — never a trailing
//                    slice — so each strategy is graded over the full era.
//   REPRODUCIBLE     randomness only via rngFor(id, drawNo); reruns are
//                    byte-identical apart from meta.generatedAt.
//   MATCH COUNT ONLY no payout / prize-sharing strategies: rows exist to
//                    match numbers, not to dodge co-winners.
//
// The output is a full rewrite of public/data/strategies.json — nothing is
// carried over from previous artifacts, so no unverifiable row can survive.
//
// EVALUATION CACHE — data/league-cache.json (committed artifact, not served).
// A fold's result depends only on the draws strictly before it, so a cached
// (strategy, draw) entry stays valid while that history prefix is unchanged.
// Every draw gets a rolling SHA-256 prefix hash; an entry is reused only when
// its recorded prefix hash matches the prefix map as it was LOADED — never
// the map this run writes, which the first rule to recompute a fold updates.
// A new draw appends one fold and recomputes nothing else; an edit anywhere
// in the archive invalidates exactly the folds whose prefix changed, for
// every rule. The current pick depends on the whole archive, so it is cached
// against the rolling hash after the LAST ARCHIVED draw, and reused only when
// its recorded hash equals that one. The next draw is never archived and has
// no prefix hash of its own: an entry without a hash, or with any other, is a
// miss and the pick is recomputed — a new draw re-picks every strategy.
// npm run verify:data recomputes every table row's pick through the shared
// spec assembly — from the rules, except that a rule which is not
// reproducible across processes contributes the line this build recorded for
// the archive — and fails on a pick that is not what its rule produces for
// the next draw.
//
// CARD FACTS — every table row also carries two facts computed from the
// archive, no editorial text: `pickFacts`, the line's own "why these six"
// (lineFacts in league-specs.mjs: carry from the last draw, sum band, odd/low
// split, longest run, longest wait), and `live`, the recent record since
// LIVE_FROM_DRAW (league-eval.mjs; printed as "Since #4233"; the table's rows
// are re-selected on every rebuild, so it is not an out-of-sample test) —
// folds, main numbers matched, prize folds. verify:data re-derives both: the
// facts through the same lineFacts,
// the live record from the cached picks re-graded against draws.json, never
// from the stored grades.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { CHANCE, LIVE_FROM_DRAW, evaluateStrategy, round2 } from "./lib/league-eval.mjs";
import { archiveHashes, assembleLeague, lineFacts, parseSumBand } from "./lib/league-specs.mjs";
import { scoreLine } from "./lib/toto.mjs";
import { CROSS_PANEL_PLAYBOOK } from "./lib/cross-panel-playbook.mjs";

const DATA_DIR = fileURLToPath(new URL("../public/data/", import.meta.url));

const CACHE_PATH = fileURLToPath(new URL("../data/league-cache.json", import.meta.url));
const CACHE_VERSION = 1;

const main = async () => {
    const draws = JSON.parse(await readFile(`${DATA_DIR}draws.json`, "utf8"));
    // The specs, fold window, next target and consensus vote come from the
    // one assembly verify:data shares, so its fresh-pick gate recomputes a
    // current pick through exactly what this build evaluates.
    const { era, foldStart, foldEnd, nextDrawNo, nextTarget, env, baseSpecs, crossPanelSpecs, specs, baseSetHash, vote } = assembleLeague(draws);
    const expectedHits = CHANCE.expectedHitsPerLine;
    // The common sum band the card's facts name — the analysis's own modal
    // range, read by verify:data from the same file.
    const sumBand = parseSumBand(JSON.parse(await readFile(`${DATA_DIR}analysis.json`, "utf8"))?.sum?.modalRange);

    // The rolling hashes of the archive — prefixes.get(n) is the hash of
    // every draw THROUGH n, n itself included, because a fold entry stores
    // the grade against draw n — come from the one derivation verify:data
    // shares.
    // The current pick depends on EVERY archived draw, so its cache entry
    // carries the hash after the last one — never a prefix lookup on the
    // next draw's number, which is not archived and so has no entry.
    const { prefixes, archiveHash } = archiveHashes(draws);

    // Load the evaluation cache; any structural drift means a full recompute.
    let cache;
    try {
        const parsed = JSON.parse(await readFile(CACHE_PATH, "utf8"));
        cache = parsed?.version === CACHE_VERSION && parsed.prefixes && parsed.entries && parsed.nextPicks ? parsed : null;
    } catch {
        cache = null;
    }
    if (!cache) cache = { version: CACHE_VERSION, prefixes: {}, entries: {}, nextPicks: {} };
    // A fold entry is validated against the prefix hashes as they were
    // LOADED. The first rule to recompute a fold records the fold's new
    // prefix in the map being written; had the other rules checked that map,
    // their entries — computed under the old prefix — would pass.
    const storedPrefixes = cache.prefixes;
    cache.prefixes = { ...storedPrefixes };
    let hits = 0;
    let misses = 0;
    let pickHits = 0;

    // Prize-hit events per strategy: every fold where the line won a prize
    // tier. onPick fires once per fold (cached folds included), so the events
    // assemble without re-running a single rule; the group is recomputed from
    // the pick and the draw, exactly as the evaluator graded it. Hit facts
    // only — which draw, which line, which tier — never prize money.
    const drawByNo = new Map(era.map((draw) => [draw.draw, draw]));
    const prizeEvents = new Map();
    const collectEvent = (specId, drawNo, pick) => {
        const draw = drawByNo.get(drawNo);
        if (!draw) return; // the next-draw pick has no archived draw yet
        const group = scoreLine(pick, draw);
        if (group === 0) return;
        let list = prizeEvents.get(specId);
        if (!list) prizeEvents.set(specId, (list = []));
        list.push({ d: drawNo, date: draw.date, g: group, p: pick });
    };

    const evaluate = (spec, onPick, scope = "") => {
        const key = (drawNo) => (scope ? `${spec.id}:${scope}:${drawNo}` : `${spec.id}:${drawNo}`);
        const prefixKey = (drawNo) => (scope ? `${scope}:${drawNo}` : String(drawNo));
        const nextKey = () => (scope ? `${spec.id}:${scope}` : spec.id);
        const foldCache = {
            get: (drawNo) => {
                const entry = cache.entries[key(drawNo)];
                if (!entry || storedPrefixes[prefixKey(drawNo)] !== prefixes.get(drawNo)) return undefined;
                hits += 1;
                return entry;
            },
            set: (drawNo, entry) => {
                misses += 1;
                cache.entries[key(drawNo)] = entry;
                cache.prefixes[prefixKey(drawNo)] = prefixes.get(drawNo);
            },
        };
        const nextPickCache = {
            get: () => {
                const entry = cache.nextPicks[nextKey()];
                if (!entry || entry.h !== archiveHash) return undefined;
                pickHits += 1;
                return entry.p;
            },
            set: (pick) => {
                cache.nextPicks[nextKey()] = { h: archiveHash, p: pick };
            },
        };
        return evaluateStrategy(spec, era, foldStart, foldEnd, expectedHits, {
            prepare: spec.prepare,
            nextTarget,
            foldCache,
            nextPickCache,
            onPick,
            prepareEnv: env,
        });
    };

    // Phase 1 — the base league. Every fold's pick is recorded so the
    // consensus vote can be assembled without re-running a single rule.
    const rows = [];
    for (const spec of baseSpecs) {
        rows.push(
            evaluate(spec, (drawNo, pick) => {
                collectEvent(spec.id, drawNo, pick);
                vote.recordFoldPick(drawNo, pick);
            }),
        );
    }
    // The current (next-draw) consensus uses every base rule's next pick.
    for (const row of rows) vote.recordCurrentPick(row.currentPick);

    // Phase 2 — the cross-panel family, now that the vote is known. Their
    // cache entries live under the base-set fingerprint, so a change to the
    // base rules invalidates exactly these and nothing else.
    for (const spec of crossPanelSpecs) {
        rows.push(evaluate(spec, (drawNo, pick) => collectEvent(spec.id, drawNo, pick), baseSetHash));
    }

    // The hot score — "who is winning NOW": every prize fold contributes
    // 0.5^(draws since / half-life), so a prize in the last graded draw
    // counts 1.0 and one from 100 draws ago 0.5. rank/score stay the
    // all-window metrics; this is the recency ranking the league table's
    // Hot sort reads.
    const HOT_HALF_LIFE = 100;
    const decay = (drawNo) => 0.5 ** ((nextDrawNo - drawNo) / HOT_HALF_LIFE);
    const chanceHotScore = round2(
        (CHANCE.prizesPer100Draws / 100) *
            Array.from({ length: foldEnd - foldStart }, (_, i) => decay(era[foldStart + i].draw)).reduce((a, b) => a + b, 0),
    );
    for (const row of rows) {
        const events = prizeEvents.get(row.id) ?? [];
        row.hotScore = round2(events.reduce((acc, event) => acc + decay(event.d), 0));
        // The most recent fold that won anything — the Hot sort leads with it.
        row.lastPrizeDraw = events.length ? Math.max(...events.map((event) => event.d)) : null;
    }

    // Below-chance cleanup: any strategy that performs worse than the honest
    // chance baseline (quickpick — seeded uniform 6-of-49) on EITHER axis —
    // raw match score or prize-fold count — is dropped from the league table
    // instead of riding along as filler. Every rule still ran, so the
    // Phase-2 consensus stays whole; only the report is trimmed.
    const baseline = rows.find((row) => row.id === "quickpick");
    if (!baseline) throw new Error("chance baseline row missing: quickpick");
    const belowBaseline = rows.filter(
        (row) => row.score < baseline.score || row.totalPrizes < baseline.totalPrizes,
    );
    const kept = rows.filter((row) => row.score >= baseline.score && row.totalPrizes >= baseline.totalPrizes);
    const keptIds = new Set(kept.map((row) => row.id));

    kept.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));

    // Owner rule (2026-11-13, tightened 2026-11-20): retire rows whose last
    // prize is older than 50 draws from the NEXT draw. The event ledger keeps
    // their full history; only the league table is trimmed. The quickpick
    // baseline is never retired — the below-chance cleanup needs it.
    const STALE_LIMIT_DRAWS = 50;
    const lastPrizeOf = (specId) => {
        const evs = prizeEvents.get(specId);
        return evs && evs.length ? evs[evs.length - 1].d : null;
    };
    const retiredStale = kept.filter(
        (row) => row.id !== "quickpick" && lastPrizeOf(row.id) != null && nextDrawNo - lastPrizeOf(row.id) > STALE_LIMIT_DRAWS,
    );
    const retiredIds = new Set(retiredStale.map((row) => row.id));
    const table = retiredIds.size ? kept.filter((row) => !retiredIds.has(row.id)) : kept;

    table.forEach((row, i) => {
        row.rank = i + 1;
    });

    // Why these six: each row's line read off the archive through the one
    // helper verify:data recomputes it with — no editorial text, just the
    // carry, the sum against the most common band, the shape, the longest run
    // and the longest wait. The live record (row.live) came with the
    // evaluation.
    for (const row of table) row.pickFacts = lineFacts(row.currentPick, era, sumBand);

    // Display score: raw prize points are ladder-weighted (G7=1, G6=2, G5=3,
    // G4=4, G3=5, G2=8, G1=13 — TIER_WEIGHTS), so scores are small integers.
    // Normalise on a log scale against the league's THEORETICAL CEILING — every
    // fold a Group 1, folds × 13 points — not against the current
    // leader. The absolute anchor keeps 100 an impossible perfect league
    // instead of a badge the leader gets for free: the top sits well below
    // 100, chance-grade rows sit near the low tens, zero-score rows floor
    // at 1, and the number stays comparable as the fold count grows.
    const ceiling = (foldEnd - foldStart) * 13;
    for (const row of table) row.score100 = Math.max(1, 1 + Math.round((99 * Math.log1p(row.score)) / Math.log1p(ceiling)));

    const league = {
        meta: {
            generatedAt: new Date(Date.now() + 8 * 3600e3).toISOString().replace("Z", "+08:00"),
            nextDraw: nextDrawNo,
            folds: foldEnd - foldStart,
            chance: CHANCE,
            hot: { halfLifeDraws: HOT_HALF_LIFE, chanceHotScore },
            liveFromDraw: LIVE_FROM_DRAW,
            families: [...new Set(table.map((row) => row.family))].sort((a, b) => a.localeCompare(b)),
        },
        strategies: table,
    };
    await writeFile(`${DATA_DIR}strategies.json`, JSON.stringify(league, 1), "utf8");

    // The prize-hit ledger: per graded rule, every fold that won a prize —
    // the draw, its date, the tier and the exact line. Pure hit facts; the UI's
    // tier tiles expand to show them. The ledger covers EVERY rule, including
    // the rows the below-chance cleanup trimmed from the league table, so a
    // strategy that just won is never invisible; meta.directory names them all
    // and marks which ones sit in the trimmed table.
    const eventLedger = {
        meta: {
            generatedAt: league.meta.generatedAt,
            nextDraw: nextDrawNo,
            folds: foldEnd - foldStart,
            directory: Object.fromEntries(
                specs.map((spec) => [spec.id, { name: spec.name, family: spec.family, kept: keptIds.has(spec.id) && !retiredIds.has(spec.id) }]),
            ),
        },
        strategies: Object.fromEntries(
            specs.map((spec) => [spec.id, (prizeEvents.get(spec.id) ?? []).sort((a, b) => a.d - b.d)]),
        ),
    };
    await writeFile(`${DATA_DIR}prize-events.json`, JSON.stringify(eventLedger, 1), "utf8");

    // The playbook pairs each cross-panel strategy's document evidence with
    // the live league row it produced.
    const rowById = new Map(table.map((row) => [row.id, row]));
    const playbook = {
        meta: {
            generatedAt: league.meta.generatedAt,
            nextDraw: nextDrawNo,
            family: "Cross-Panel",
            source: "toto_10_gambler_strategies.docx",
        },
        strategies: CROSS_PANEL_PLAYBOOK.filter((entry) => keptIds.has(entry.id)).map((entry) => {
            const row = rowById.get(entry.id);
            if (!row) throw new Error(`playbook entry without a league row: ${entry.id}`);
            return {
                ...entry,
                row: {
                    id: row.id,
                    name: row.name,
                    rank: row.rank,
                    score: row.score,
                    totalHits: row.totalHits,
                    meanHits: row.meanHits,
                    twoPlusDraws: row.twoPlusDraws,
                    currentPick: row.currentPick,
                },
            };
        }),
    };
    await writeFile(`${DATA_DIR}cross-panel-playbook.json`, JSON.stringify(playbook, 1), "utf8");

    await mkdir(fileURLToPath(new URL("..", import.meta.url)) + "data", { recursive: true });

    // Prune the cache down to the keys the current rule set actually uses.
    // A base rule that was removed, or a Phase-2 entry left behind by an
    // older base-set fingerprint, would otherwise sit in the file forever.
    const validEntryKeys = new Set();
    const validNextPickKeys = new Set();
    for (const spec of baseSpecs) {
        validNextPickKeys.add(spec.id);
        for (let i = foldStart; i < foldEnd; i += 1) validEntryKeys.add(`${spec.id}:${era[i].draw}`);
    }
    for (const spec of crossPanelSpecs) {
        validNextPickKeys.add(`${spec.id}:${baseSetHash}`);
        for (let i = foldStart; i < foldEnd; i += 1) {
            validEntryKeys.add(`${spec.id}:${baseSetHash}:${era[i].draw}`);
        }
    }
    for (const entryKey of Object.keys(cache.entries)) {
        if (!validEntryKeys.has(entryKey)) delete cache.entries[entryKey];
    }
    for (const pickKey of Object.keys(cache.nextPicks)) {
        if (!validNextPickKeys.has(pickKey)) delete cache.nextPicks[pickKey];
    }

    await writeFile(CACHE_PATH, `${JSON.stringify(cache, 1)}\n`, "utf8");

    console.log(
        "id".padEnd(21) +
            "family".padEnd(16) +
            "pick".padEnd(19) +
            "hits".padStart(5) +
            "2+".padStart(4) +
            "prz".padStart(4) +
            "z".padStart(6) +
            "score".padStart(7) +
            "rank".padStart(5),
    );
    for (const row of kept) {
        console.log(
            row.id.padEnd(21) +
                row.family.padEnd(16) +
                row.currentPick.map((n) => String(n).padStart(2, "0")).join(" ").padEnd(19) +
                String(row.totalHits).padStart(5) +
                String(row.twoPlusDraws).padStart(4) +
                String(row.totalPrizes).padStart(4) +
                String(row.zScore).padStart(6) +
                String(row.score).padStart(7) +
                String(row.rank).padStart(5),
        );
    }
    console.log(
        `\n${kept.length} strategies over ${foldEnd - foldStart} expanding walk-forward folds ` +
            `(chance: ${CHANCE.hitsPer100Draws} hits, ${CHANCE.twoPlusPer100Draws} draws with 2+, ${CHANCE.prizesPer100Draws} prizes per 100). ` +
            `${belowBaseline.length} rows below the chance baseline (quickpick — score ${baseline.score}, ${baseline.totalPrizes} prize folds) dropped. ` +
            `Next draw ${nextDrawNo}. Cache: ${hits} fold hits / ${misses} misses, ${pickHits}/${specs.length} current picks reused.`,
    );
};

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
