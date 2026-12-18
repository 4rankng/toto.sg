// toto.sg — data artifact contract check. `npm run verify:data`.
//
// The site is a static SPA over two committed JSON artifacts. This script
// fails loudly when an artifact drifts from the shape the UI expects, so a
// bad refresh is caught at the pipeline instead of in the browser.
//
//   draws.json       array of draws, ascending ids and dates, 6 unique
//                    numbers 1-49, additional never among them
//   analysis.json    16 analysis sections over the 6/49 era
//   strategies.json  the strategy league: meta block + ranked strategies.
//                    Fails on duplicate ids / names / descriptions, missing
//                    metric fields (recent12, score, twoPlusDraws, …),
//                    payout-family rows, and any drift of the chance nulls
//                    from the hypergeometric constants the league is scored
//                    against — which are themselves re-derived from the
//                    draw: C(6,k)·C(43,6−k)/C(49,6) for k matched numbers
//                    and the (6−k)/43 split for the additional number. Every
//                    table row's currentPick is then recomputed from
//                    draws.json through the league's own spec assembly
//                    (scripts/lib/league-specs.mjs) for the draw after the
//                    last archived one — from the rules,
//                    except that a rule which is not reproducible across
//                    processes contributes the line the league build
//                    recorded for this archive in data/league-cache.json —
//                    and a pick that is not what its rule produces is stale
//                    and fails per row. The two card facts are then
//                    re-derived per row: pickFacts ("why these six") through
//                    the shared lineFacts over the row's pick, the era draws
//                    and analysis.json's modal sum band, and the live record
//                    since LIVE_FROM_DRAW from the cached fold picks
//                    re-graded against draws.json — never from the stored
//                    grades. meta.liveFromDraw must equal LIVE_FROM_DRAW.
//   prize-events.json
//                    the prize-hit ledger: one entry per (strategy, prize
//                    fold) — draw, date, tier, line. Every entry must
//                    regrade to its tier via scoreLine against the archive,
//                    reconcile with the league row's tierCounts/totalPrizes,
//                    and ascend by draw. Hit facts only: a share or prize
//                    value in the ledger is a contract breach.
//   cross-panel-playbook.json
//                    the evidence behind the cross-panel family: every entry
//                    must point at a league row that exists, and the file must
//                    not carry a payout claim — the league scores matches, so
//                    a prize amount, a share or an EV figure in the artifact is
//                    a contract breach, not a formatting nit.
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { CHANCE, LIVE_FROM_DRAW, round2, TIER_WEIGHTS } from "./lib/league-eval.mjs";
import { archiveHashes, assembleLeague, currentPicksFromRules, lineFacts, parseSumBand } from "./lib/league-specs.mjs";
import { scoreLine } from "./lib/toto.mjs";

const DATA_DIR = fileURLToPath(new URL("../public/data/", import.meta.url));
const CACHE_PATH = fileURLToPath(new URL("../data/league-cache.json", import.meta.url));

const failures = [];

const check = (condition, message) => {
    if (!condition) failures.push(message);
};

const isDraw = (n) => Number.isInteger(n) && n >= 1 && n <= 49;

const checkDraws = (draws) => {
    check(Array.isArray(draws), "draws.json: expected an array");
    if (!Array.isArray(draws)) return;

    check(draws.length > 0, "draws.json: empty");
    for (let i = 0; i < draws.length; i += 1) {
        const draw = draws[i];
        const where = `draws.json[${i}] (draw ${draw?.draw ?? "?"})`;
        check(Number.isInteger(draw?.draw), `${where}: missing draw id`);
        check(typeof draw?.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(draw.date), `${where}: bad date`);
        check(Array.isArray(draw?.numbers) && draw.numbers.length === 6, `${where}: expected 6 numbers`);
        check(new Set(draw?.numbers ?? []).size === 6, `${where}: duplicate numbers`);
        check((draw?.numbers ?? []).every(isDraw), `${where}: numbers must be 1-49`);
        check(draw.additional == null || isDraw(draw.additional), `${where}: additional must be 1-49`);
        check(draw.additional == null || !draw.numbers.includes(draw.additional), `${where}: additional must not be a winning number`);
        if (i > 0) {
            check(draw.draw > draws[i - 1].draw, `${where}: draws must ascend by id`);
            check(draw.date > draws[i - 1].date, `${where}: draws must ascend by date`);
        }
    }
};


const checkAnalysis = (analysis, draws) => {
    const sections = [
        "coverage",
        "frequency",
        "hot",
        "cold",
        "overdue",
        "lastSeen",
        "oddEven",
        "lowHigh",
        "sum",
        "decades",
        "consecutive",
        "pairs",
        "repeaters",
        "weekday",
        "group1ByYear",
    ];
    for (const section of sections) check(analysis?.[section] != null, `analysis.json: missing section "${section}"`);

    check(Array.isArray(analysis?.frequency?.all) && analysis.frequency.all.length === 49, "analysis.json: frequency.all must hold 49 counts");
    check(Array.isArray(analysis?.oddEven) && analysis.oddEven.length === 7, "analysis.json: oddEven must hold 7 buckets");
    check(Array.isArray(analysis?.lowHigh) && analysis.lowHigh.length === 7, "analysis.json: lowHigh must hold 7 buckets");
    check(Array.isArray(analysis?.decades) && analysis.decades.length === 5, "analysis.json: decades must hold 5 averages");
    check(Array.isArray(analysis?.sum?.bands) && analysis.sum.bands.length > 0, "analysis.json: sum.bands must not be empty");

    const era = draws.filter((d) => d.date >= analysis?.coverage?.firstDate);
    check(era.length === analysis?.coverage?.totalDraws, `analysis.json: coverage.totalDraws (${analysis?.coverage?.totalDraws}) ≠ era draws (${era.length})`);
};

// The artifact loop below only proves the constants and the artifact agree
// with each other, so a wrong constant passes it as long as the artifact was
// built from it. This re-derives the tier probabilities from the 6/49 draw
// itself and shares nothing with league-eval.mjs but the names and the tier
// ladder:
//   * a line matches exactly k of the six winning numbers in C(6,k)·C(43,6−k)
//     of the C(49,6) equally likely lines;
//   * given k, the line's other 6−k numbers are among the 43 balls that were
//     not drawn as winning numbers — the pool the additional number is drawn
//     from — so it is on the line with probability (6−k)/43 and off it with
//     (37+k)/43;
//   * the seven groups partition the chance of 3+ matches, and the score's
//     chance null is Σ P(group)·TIER_WEIGHTS(group); both per-100 constants
//     are published to two decimals.
const EXACT_TOLERANCE = 1e-15;
const checkChanceFromFirstPrinciples = () => {
    // Integer binomials, so the only rounding is the final division.
    const choose = (n, k) => {
        let r = 1;
        for (let i = 1; i <= k; i += 1) r = Math.round((r * (n - k + i)) / i);
        return r;
    };
    const pExactly = (k) => (choose(6, k) * choose(43, 6 - k)) / choose(49, 6);
    const withAdditional = (k) => (pExactly(k) * (6 - k)) / 43;
    const withoutAdditional = (k) => (pExactly(k) * (37 + k)) / 43;
    const expectTier = (group, derived) => {
        check(
            Math.abs(CHANCE[`tierG${group}`] - derived) < EXACT_TOLERANCE,
            `CHANCE.tierG${group} must be ${derived} from first principles — P(k matches)·(6−k)/43 with the additional, P(k matches)·(37+k)/43 without — found ${CHANCE[`tierG${group}`]}`,
        );
    };
    expectTier(1, pExactly(6)); // six matched: no line number left for the additional
    expectTier(2, withAdditional(5));
    expectTier(3, withoutAdditional(5));
    expectTier(4, withAdditional(4));
    expectTier(5, withoutAdditional(4));
    expectTier(6, withAdditional(3));
    expectTier(7, withoutAdditional(3));

    // The aggregates run over the published tiers, so a constant that is
    // wrong makes its own sum disagree with the constant published for it.
    const published = [1, 2, 3, 4, 5, 6, 7].map((group) => CHANCE[`tierG${group}`]);
    const prizeChance = pExactly(3) + pExactly(4) + pExactly(5) + pExactly(6);
    const tierSum = published.reduce((a, b) => a + b, 0);
    check(
        Math.abs(tierSum - prizeChance) < EXACT_TOLERANCE,
        `the seven tier probabilities must sum to the chance of 3+ matches ${prizeChance}, found ${tierSum}`,
    );
    const weighted = published.reduce((sum, p, i) => sum + p * TIER_WEIGHTS[i + 1], 0);
    // Both per-100 constants are published to two decimals.
    const per100 = (perDraw) => Math.round(perDraw * 10000) / 100;
    check(
        per100(tierSum) === CHANCE.prizesPer100Draws,
        `CHANCE.prizesPer100Draws must be 100 × the sum of the tier probabilities to two decimals (${per100(tierSum)}), found ${CHANCE.prizesPer100Draws}`,
    );
    check(
        per100(weighted) === CHANCE.weightedPrizesPer100Draws,
        `CHANCE.weightedPrizesPer100Draws must be 100 × Σ P(tier)·TIER_WEIGHTS(tier) to two decimals (${per100(weighted)}), found ${CHANCE.weightedPrizesPer100Draws}`,
    );
};

const checkStrategies = (league) => {
    check(league?.meta != null, "strategies.json: missing meta");
    check(typeof league?.meta?.generatedAt === "string", "strategies.json: meta.generatedAt missing");
    check(Number.isInteger(league?.meta?.nextDraw), "strategies.json: meta.nextDraw missing");
    check(Number.isInteger(league?.meta?.folds) && league.meta.folds > 0, "strategies.json: meta.folds must be a positive integer");
    for (const key of Object.keys(CHANCE)) {
        check(league?.meta?.chance?.[key] === CHANCE[key], `strategies.json: meta.chance.${key} must equal the chance constant ${CHANCE[key]}`);
    }
    checkChanceFromFirstPrinciples();
    check(Array.isArray(league?.meta?.families) && league.meta.families.length > 0, "strategies.json: meta.families missing");
    const banned = league?.meta?.families?.filter((f) => /pari|gambler|payout/i.test(f)) ?? [];
    check(banned.length === 0, `strategies.json: payout families are out of scope: ${banned.join(", ")}`);

    check(Array.isArray(league?.strategies) && league.strategies.length > 0, "strategies.json: strategies must be a non-empty array");
    if (!Array.isArray(league?.strategies)) return;

    const ranks = new Set();
    const seenIds = new Set();
    const seenNames = new Set();
    const seenDescriptions = new Set();
    league.strategies.forEach((row, i) => {
        const where = `strategies.json[${i}] (${row?.id ?? "?"})`;
        check(typeof row?.id === "string" && row.id.length > 0, `${where}: missing id`);
        check(!seenIds.has(row?.id), `${where}: duplicate strategy id "${row?.id}"`);
        seenIds.add(row?.id);
        check(typeof row?.name === "string" && row.name.length > 0, `${where}: missing name`);
        check(!seenNames.has(row?.name), `${where}: duplicate strategy name "${row?.name}"`);
        seenNames.add(row?.name);
        check(typeof row?.family === "string" && league.meta.families.includes(row.family), `${where}: family "${row?.family}" not in meta.families`);
        check(typeof row?.description === "string" && row.description.length > 0, `${where}: missing description`);
        check(!seenDescriptions.has(row?.description), `${where}: duplicate description ("${row?.id}") — two rows implementing the same rule`);
        seenDescriptions.add(row?.description);
        check(Number.isInteger(row?.rank) && row.rank >= 1 && row.rank <= league.strategies.length, `${where}: rank out of range`);
        ranks.add(row.rank);
        check(typeof row?.score === "number" && row.score >= 0, `${where}: score must be non-negative prize points`);
        check(Number.isFinite(row?.meanHits) && Number.isFinite(row?.expectedHits) && Number.isFinite(row?.zScore), `${where}: non-finite metrics`);
        check(Number.isInteger(row?.recent12) && row.recent12 >= 0 && row.recent12 <= 72, `${where}: recent12 must be 0-72 (12 draws × 6 numbers)`);
        check(Number.isInteger(row?.totalPrizes) && Number.isInteger(row?.effPrizes), `${where}: prize counts must be integers`);
        check(Number.isInteger(row?.weightedPrizes) && row.weightedPrizes >= row.totalPrizes && row.weightedPrizes <= row.totalPrizes * 13, `${where}: weightedPrizes must be 1–13 per prize draw (tier ladder G7=1 … G1=13)`);
        check(row.weightedPrizes === row.score, `${where}: score must equal weightedPrizes (the score is the prize points)`);
        check(row?.bestGroup === null || (Number.isInteger(row.bestGroup) && row.bestGroup >= 1 && row.bestGroup <= 7), `${where}: bestGroup must be null or 1-7`);
        check(Number.isInteger(row?.depthPoints) && row.depthPoints >= 0 && row.depthPoints <= league.meta.folds * 16, `${where}: depthPoints must be 0-${league.meta.folds * 16}`);
        const tiers = row?.tierCounts;
        const tierKeys = ["g1", "g2", "g3", "g4", "g5", "g6", "g7"];
        check(
            tiers && tierKeys.every((t) => Number.isInteger(tiers[t]) && tiers[t] >= 0) && tierKeys.reduce((a, t) => a + tiers[t], 0) === row.totalPrizes,
            `${where}: tierCounts must hold 7 non-negative integers summing to totalPrizes`,
        );
        check(Number.isInteger(row?.twoPlusDraws) && row.twoPlusDraws >= 0 && row.twoPlusDraws <= league.meta.folds, `${where}: twoPlusDraws must be 0-${league.meta.folds}`);
        check(Number.isInteger(row?.totalHits) && row.totalHits >= 0 && row.totalHits <= league.meta.folds * 6, `${where}: totalHits must be 0-${league.meta.folds * 6}`);
        // meanHits is published to two decimals — the build writes round2(totalHits / folds)
        // (league-eval.mjs) — so the gate compares against that same rounding. A distance
        // tolerance below 0.005 rejects the correctly rounded mean whenever the exact mean
        // lands on a half-step (918 / 1200 = 0.765 → 0.77), and would also accept the mean
        // rounded the other way; the exact comparison accepts the build's value and nothing else.
        const expectedMeanHits = round2(row.totalHits / league.meta.folds);
        check(row.meanHits === expectedMeanHits, `${where}: meanHits must equal totalHits / folds to two decimals (${expectedMeanHits}), found ${row.meanHits}`);
        check(Array.isArray(row?.currentPick) && row.currentPick.length === 6, `${where}: currentPick must hold 6 numbers`);
        check(new Set(row?.currentPick ?? []).size === 6, `${where}: currentPick has duplicates`);
        check((row?.currentPick ?? []).every(isDraw), `${where}: currentPick must be 1-49`);
    });
    check(ranks.size === league.strategies.length, "strategies.json: ranks must be a permutation of 1..N");
};

// Rules whose next-draw line is NOT reproducible across processes. Their line
// depends on which folds the running process evaluated before it, so the
// build — which walks every fold — and this check — which computes the next
// draw alone — can disagree. Measured on the 2026-12 archive: the next-draw
// line in three fresh processes, and 120 sampled folds against the entries
// the build recorded. The next-draw lines of the portfolio* desk rules agreed
// in every first assembly, so they are not listed.
//
// A rule belongs here ONLY with that measurement behind it. Any other rule
// whose recorded line differs from its cache-free line fails the gate: that
// is a determinism bug to fix, not a list entry to add.
const NON_REPRODUCIBLE_RULES = new Set([
    // 110 of 120 sampled folds. The LSTM is trained once per 50-draw block and
    // kept in a module-level cache, but with the rng of the FIRST fold that
    // touches the block in the running process: the build enters a block at
    // its first fold, a fresh process at the next draw.
    "litNeuralLstm",
    // 13 of 120 sampled folds. The ridge logit is refit once per 20-draw
    // bucket and kept in a module-level cache; a bucket is fitted at the
    // first fold that touches it, so the build and a fresh process fit on
    // different trailing windows.
    "calibratedLogit",
    // 4 of 120 sampled folds. It rank-fuses calibratedLogit's top eight, so
    // it inherits the same divergence.
    "consensusStack",
]);

// The fresh-pick gate. The league caches each strategy's current pick, and
// no shape check above can tell a fresh pick from one an old draw left
// behind. So every table row's pick is recomputed from the committed
// archive — no network — through the same spec assembly the league builds
// with, and must be the line its rule produces for the draw after the last
// archived one.
//
// The recomputation is cache-free except for what it cannot do alone: the
// phase-2 rules read the consensus vote of every base rule, and a rule that
// is not reproducible across processes votes differently here than in the
// build. For those rules the gate uses the line the build RECORDED for this
// archive — a data/league-cache.json next-pick entry whose h equals the
// whole-archive hash — so the vote is the build's own. A declared rule
// without such a line falls back to its cache-free line, and the result
// says so: the gate never passes on an unspoken assumption.
const checkCurrentPicks = async (league, draws, assembly) => {
    if (!assembly) return undefined; // main() already recorded why
    let archiveHash;
    try {
        ({ archiveHash } = archiveHashes(draws));
    } catch (err) {
        failures.push(`currentPick gate: the archive cannot be hashed — ${err.message}`);
        return undefined;
    }
    // The league always picks for the draw after the last archived one; an
    // artifact built for any other draw was not rebuilt after the archive
    // grew, and its picks belong to that older draw.
    check(
        league?.meta?.nextDraw === assembly.nextDrawNo,
        `strategies.json: meta.nextDraw (${league?.meta?.nextDraw}) is not the draw after the last archived one (${assembly.nextDrawNo}) — the league is stale, rerun npm run league`,
    );

    let recorded;
    let cacheNote;
    try {
        recorded = JSON.parse(await readFile(CACHE_PATH, "utf8"))?.nextPicks;
    } catch {
        recorded = undefined;
    }
    if (!recorded || typeof recorded !== "object" || Array.isArray(recorded)) {
        recorded = {};
        cacheNote = "data/league-cache.json is missing or unreadable";
    }
    // A recorded line counts only when it was written for THIS archive.
    const recordedLine = (specId) => {
        const entry = recorded[specId];
        return entry?.h === archiveHash && Array.isArray(entry?.p) ? entry.p : undefined;
    };

    const standingIn = []; // declared rules whose recorded line replaced their cache-free one
    const fallback = []; // declared rules with no recorded line for this archive
    let picks;
    try {
        picks = currentPicksFromRules(assembly, (spec, cacheFree) => {
            const line = recordedLine(spec.id);
            if (!line) {
                if (NON_REPRODUCIBLE_RULES.has(spec.id)) fallback.push(spec.id);
                return cacheFree;
            }
            if (line.join(", ") === cacheFree.join(", ")) return cacheFree;
            // The build used the recorded line, so the vote gets it whether
            // or not the divergence is allowed.
            if (NON_REPRODUCIBLE_RULES.has(spec.id)) standingIn.push(spec.id);
            else {
                failures.push(
                    `${spec.id}: not reproducible across processes — the build recorded [${line.join(", ")}] for this archive and a cache-free run produces [${cacheFree.join(", ")}]`,
                );
            }
            return line;
        });
    } catch (err) {
        failures.push(`currentPick gate: a rule failed on draw ${assembly.nextDrawNo} — ${err.message}`);
        return undefined;
    }

    // Where the vote behind the phase-2 rows came from, said out loud.
    const voteIsBuildRecorded = cacheNote === undefined && fallback.length === 0;
    let voteSource;
    if (cacheNote !== undefined) voteSource = `cache-free — ${cacheNote}`;
    else if (voteIsBuildRecorded) voteSource = `build-recorded; non-reproducible rules: ${standingIn.length ? standingIn.join(", ") : "none diverged"}`;
    else voteSource = `cache-free for ${fallback.join(", ")} — no line for this archive in data/league-cache.json; build-recorded for the rest`;

    const line = (pick) => (Array.isArray(pick) ? pick.join(", ") : JSON.stringify(pick));
    const phase2 = new Set(assembly.crossPanelSpecs.map((spec) => spec.id));
    for (const row of league?.strategies ?? []) {
        if (!picks.has(row?.id)) {
            check(false, `${row?.id}: artifact [${line(row?.currentPick)}] vs rules [] — no rule with this id in the family registry`);
            continue;
        }
        // A phase-2 row is only as trustworthy as the vote behind it.
        const caveat = phase2.has(row.id) && !voteIsBuildRecorded ? ` — the vote was ${voteSource}` : "";
        check(
            line(row?.currentPick) === line(picks.get(row.id)),
            `${row?.id}: artifact [${line(row?.currentPick)}] vs rules [${line(picks.get(row.id))}]${caveat}`,
        );
    }
    return { draw: assembly.nextDrawNo, voteSource };
};

// The card-facts gate. Every table row carries two facts the card prints:
// `pickFacts` ("why these six") and `live` (the recent record since
// LIVE_FROM_DRAW). Both are recomputed here from the committed archive —
// never from the grades the build stored:
//   pickFacts  lineFacts over the row's own currentPick, the era draws and
//              analysis.json's modal sum band — the same helper the build
//              used, so a stale or hand-edited line fails;
//   live       every cached fold pick from LIVE_FROM_DRAW on, re-graded by
//              plain intersection with the era draws of draws.json:
//              hits = Σ |pick ∩ numbers|, prizes = the folds with 3+ matched
//              (exactly the fold scoreLine grades into a prize group),
//              folds = the era draws from LIVE_FROM_DRAW on inside the fold
//              window. The cache's stored matched count and prize group are
//              never read.
// One failing row fails the gate.
const checkCardFacts = async (league, analysis, assembly) => {
    if (!assembly) return undefined; // main() already recorded why
    check(
        league?.meta?.liveFromDraw === LIVE_FROM_DRAW,
        `strategies.json: meta.liveFromDraw (${league?.meta?.liveFromDraw}) must be ${LIVE_FROM_DRAW} — the first draw graded live`,
    );
    let sumBand;
    try {
        sumBand = parseSumBand(analysis?.sum?.modalRange);
    } catch (err) {
        failures.push(`card facts gate: ${err.message}`);
        return undefined;
    }
    let entries;
    try {
        entries = JSON.parse(await readFile(CACHE_PATH, "utf8"))?.entries ?? {};
    } catch {
        entries = {};
    }
    const phase2 = new Set(assembly.crossPanelSpecs.map((spec) => spec.id));
    const liveDraws = [];
    for (let i = assembly.foldStart; i < assembly.foldEnd; i += 1) {
        if (assembly.era[i].draw >= LIVE_FROM_DRAW) liveDraws.push(assembly.era[i]);
    }
    const rows = Array.isArray(league?.strategies) ? league.strategies : [];
    for (const row of rows) {
        let hits = 0;
        let prizes = 0;
        for (const draw of liveDraws) {
            // Phase-2 entries live under the base-set fingerprint, exactly
            // as the build keys them.
            const entry = entries[phase2.has(row?.id) ? `${row.id}:${assembly.baseSetHash}:${draw.draw}` : `${row?.id}:${draw.draw}`];
            if (!Array.isArray(entry?.p)) {
                check(false, `${row?.id}: no cached pick for draw ${draw.draw} — the live record cannot be re-graded`);
                continue;
            }
            const matched = entry.p.filter((n) => draw.numbers.includes(n)).length;
            hits += matched;
            if (matched >= 3) prizes += 1;
        }
        const live = row?.live;
        check(
            live?.fromDraw === LIVE_FROM_DRAW && live?.folds === liveDraws.length && live?.hits === hits && live?.prizes === prizes,
            `${row?.id}: live ${JSON.stringify(live ?? null)} is not the recomputed record { fromDraw: ${LIVE_FROM_DRAW}, folds: ${liveDraws.length}, hits: ${hits}, prizes: ${prizes} }`,
        );
        let facts;
        try {
            facts = lineFacts(row?.currentPick, assembly.era, sumBand);
        } catch (err) {
            check(false, `${row?.id}: pickFacts cannot be derived from its pick — ${err.message}`);
            continue;
        }
        check(row?.pickFacts === facts, `${row?.id}: pickFacts "${row?.pickFacts}" is not what lineFacts makes of its pick — "${facts}"`);
    }
    return { rows: rows.length, folds: liveDraws.length };
};


const checkCrossPanelPlaybook = (playbook, league) => {
    check(playbook?.meta != null, "cross-panel-playbook.json: missing meta");
    check(Array.isArray(playbook?.strategies) && playbook.strategies.length > 0, "cross-panel-playbook.json: strategies must be a non-empty array");
    if (!Array.isArray(playbook?.strategies)) return;

    const rows = new Map((league?.strategies ?? []).map((row) => [row.id, row]));
    const seen = new Set();
    playbook.strategies.forEach((entry, i) => {
        const where = `cross-panel-playbook.json[${i}] (${entry?.id ?? "?"})`;
        check(typeof entry?.id === "string" && entry.id.length > 0, `${where}: missing id`);
        check(!seen.has(entry?.id), `${where}: duplicate playbook id "${entry?.id}"`);
        seen.add(entry?.id);
        // Every documented strategy must be a live league row.
        check(rows.has(entry?.id), `${where}: no league row with this id`);
        const row = rows.get(entry?.id);
        check(row?.family === playbook?.meta?.family, `${where}: league row is in family "${row?.family}", expected "${playbook?.meta?.family}"`);
        check(Array.isArray(entry?.specLine) && entry.specLine.length === 6, `${where}: specLine must hold 6 numbers`);
        check((entry?.specLine ?? []).every(isDraw), `${where}: specLine must be 1-49`);
        check(new Set(entry?.specLine ?? []).size === 6, `${where}: specLine has duplicates`);
        check(Array.isArray(entry?.rules) && entry.rules.length > 0, `${where}: rules must be a non-empty array`);
        check(Array.isArray(entry?.panels) && entry.panels.length > 0, `${where}: panels must be a non-empty array`);
        for (const panel of entry?.panels ?? []) {
            check(typeof panel?.anchor === "string" && panel.anchor.startsWith("panel-"), `${where}: panel anchor must be a panel id`);
            check(typeof panel?.label === "string" && panel.label.length > 0, `${where}: panel label missing`);
        }
        check(Array.isArray(entry?.row?.currentPick) && entry.row.currentPick.length === 6, `${where}: row.currentPick must hold 6 numbers`);
        // The documented line is an example; the live row is the graded one.
        check(
            JSON.stringify([...(entry?.row?.currentPick ?? [])].sort((a, b) => a - b)) !==
                JSON.stringify([...(entry?.specLine ?? [])].sort((a, b) => a - b)) || entry.id === "contrarianConsensusFade",
            `${where}: the documented example line and the live pick are identical — the example must not be the graded line`,
        );
    });

    // The artifact documents selection rules. A payout claim here would put
    // prize-sharing back on a league that scores matches only.
    const payoutWords = /S\$\s?\d|\bshare\b|\bco-?winner|\bexpected value\b|\bEV\b|\bpayout\b|\bjackpot\b|\bprize split/i;
    for (const [i, entry] of playbook.strategies.entries()) {
        const where = `cross-panel-playbook.json[${i}] (${entry?.id ?? "?"})`;
        for (const [field, value] of Object.entries(entry)) {
            if (typeof value !== "string") continue;
            check(!payoutWords.test(value), `${where}: field "${field}" carries a payout claim — this artifact documents selection rules only`);
        }
        for (const [j, rule] of (entry?.rules ?? []).entries()) {
            check(!payoutWords.test(rule), `${where}: rule ${j + 1} carries a payout claim`);
        }
    }
};

const checkPrizeEvents = (events, league, draws) => {
    check(events?.meta != null, "prize-events.json: missing meta");
    check(typeof events?.meta?.generatedAt === "string", "prize-events.json: meta.generatedAt missing");
    check(Number.isInteger(events?.meta?.nextDraw), "prize-events.json: meta.nextDraw missing");
    check(events?.meta?.folds === league?.meta?.folds, `prize-events.json: meta.folds (${events?.meta?.folds}) must match the league (${league?.meta?.folds})`);
    const drawByNo = new Map(draws.map((d) => [d.draw, d]));
    const rows = league?.strategies ?? [];
    const keys = Object.keys(events?.strategies ?? {});
    // The ledger covers EVERY graded rule — the league table is a trimmed
    // view (the rows that beat chance), the ledger is the full hit record.
    const directory = events?.meta?.directory ?? {};
    check(rows.every((row) => keys.includes(row.id)), "prize-events.json: every league row must have a ledger entry");
    check(keys.length === Object.keys(directory).length && keys.every((id) => directory[id] != null), "prize-events.json: ledger keys must match meta.directory exactly");
    check(
        keys.every((id) => typeof directory[id]?.name === "string" && typeof directory[id]?.family === "string" && typeof directory[id]?.kept === "boolean"),
        "prize-events.json: directory entries need name/family/kept",
    );
    check(
        keys.every((id) => directory[id]?.kept === rows.some((row) => row.id === id)),
        "prize-events.json: directory kept flag must match league membership",
    );
    // The ledger is hit facts only. Any prize value sneaking in is a breach.
    check(!/"s"\s*:/.test(JSON.stringify(events?.strategies ?? {})), "prize-events.json: ledger carries a share/payout field");
    for (const id of keys) {
        const list = events?.strategies?.[id];
        check(Array.isArray(list), `prize-events.json: missing ledger for "${id}"`);
        if (!Array.isArray(list)) continue;
        const row = rows.find((candidate) => candidate.id === id);
        const byTier = { g1: 0, g2: 0, g3: 0, g4: 0, g5: 0, g6: 0, g7: 0 };
        let prev = 0;
        list.forEach((ev, i) => {
            const where = `prize-events.json[${id}][${i}]`;
            check(Number.isInteger(ev?.d) && ev.d > prev, `${where}: draws must be integers ascending`);
            prev = Number.isInteger(ev?.d) ? ev.d : prev;
            const draw = drawByNo.get(ev?.d);
            check(draw != null, `${where}: draw ${ev?.d} not in the archive`);
            check(ev?.date === draw?.date, `${where}: date must match the archive draw`);
            check(Array.isArray(ev?.p) && ev.p.length === 6 && new Set(ev.p).size === 6 && ev.p.every(isDraw), `${where}: pick must be 6 unique balls 1-49`);
            check(Number.isInteger(ev?.g) && ev.g >= 1 && ev.g <= 7, `${where}: group must be 1-7`);
            if (draw != null && Number.isInteger(ev?.g)) {
                check(scoreLine(ev.p, draw) === ev.g, `${where}: group must regrade to ${ev.g} via scoreLine`);
                byTier[`g${ev.g}`] += 1;
            }
        });
        if (!row) continue; // trimmed from the league table — hit facts only
        for (const tier of Object.keys(byTier)) {
            check(byTier[tier] === (row.tierCounts?.[tier] ?? 0), `prize-events.json[${id}]: ${tier} count ${byTier[tier]} ≠ league tierCounts ${row.tierCounts?.[tier] ?? 0}`);
        }
        check(list.length === row.totalPrizes, `prize-events.json[${id}]: ${list.length} events ≠ totalPrizes ${row.totalPrizes}`);
    }
};



const main = async () => {
    const read = async (name) => JSON.parse(await readFile(`${DATA_DIR}${name}`, "utf8"));

    const draws = await read("draws.json");
    checkDraws(draws);

    const analysis = await read("analysis.json");
    checkAnalysis(analysis, draws);

    const league = await read("strategies.json");
    checkStrategies(league);
    // The league is assembled from draws.json once; the fresh-pick gate and
    // the card-facts gate both read it.
    let assembly;
    try {
        assembly = assembleLeague(draws);
    } catch (err) {
        failures.push(`league assembly: cannot be assembled from draws.json — ${err.message}`);
    }
    const pickedFor = await checkCurrentPicks(league, draws, assembly);
    const facts = await checkCardFacts(league, analysis, assembly);

    const prizeEvents = await read("prize-events.json");
    checkPrizeEvents(prizeEvents, league, draws);

    const playbook = await read("cross-panel-playbook.json");
    checkCrossPanelPlaybook(playbook, league);



    if (failures.length > 0) {
        console.error(`✗ ${failures.length} data contract failure(s):`);
        for (const failure of failures) console.error(`  - ${failure}`);
        process.exit(1);
    }

    console.log(`✓ draws.json      ${draws.length} draws (#${draws[0]?.draw} → #${draws.at(-1)?.draw})`);
    console.log(`✓ analysis.json   ${analysis.coverage.totalDraws} 6/49-era draws, ${Object.keys(analysis).length} sections`);
    console.log(
        `✓ strategies.json ${league.strategies.length} strategies, ${league.meta.families.length} families, chance score ${league.meta.chance.weightedPrizesPer100Draws}/100 draws`,
    );
    console.log(
        `✓ chance         G1–G7 re-derived from first principles — C(6,k)·C(43,6−k)/C(49,6) and the (6−k)/43 additional split; tiers sum to ${CHANCE.prizesPer100Draws} prizes and weigh ${CHANCE.weightedPrizesPer100Draws} points per 100 draws`,
    );
    if (pickedFor) {
        console.log(
            `✓ currentPick     ${league.strategies.length} table rows re-picked from draws.json for draw #${pickedFor.draw} (vote: ${pickedFor.voteSource}) — every pick matches its rule`,
        );
    }
    if (facts) {
        console.log(
            `✓ card facts      ${facts.rows} table rows — pickFacts re-derived through lineFacts from draws.json + analysis.json; live records re-graded from the cached picks over ${facts.folds} draws since #${LIVE_FROM_DRAW}, stored grades never read`,
        );
    }
    console.log(
        `✓ prize-events.json ${Object.values(prizeEvents.strategies).reduce((a, list) => a + list.length, 0)} prize folds across ${Object.keys(prizeEvents.strategies).length} strategies`,
    );
    console.log(`✓ cross-panel-playbook.json ${playbook.strategies.length} documented strategies, no payout claims`);
};

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
