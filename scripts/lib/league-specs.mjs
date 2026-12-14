// toto.sg — league spec assembly, shared by the builder and the contract check.
//
// ONE place that turns the draw archive into what the league evaluates:
//
//   ERA / FOLD WINDOW   the 6/49 era; the folds are every era draw after
//                       the warm-up, over an expanding window.
//   NEXT TARGET         the draw every rule picks for — the draw after the
//                       last archived one, dated by the league's own Mon/Thu
//                       derivation.
//   FOLD-INVARIANT ENV  the FULL sorted archive (both ball pools — the desk
//                       and match-rate desks read it) and the era boundary,
//                       handed to every family prepare via evaluateStrategy.
//   SPECS               one row tuple → one spec, derived from the family
//                       registry: every phase-1 family, then the phase-2
//                       families, in registry order.
//   THE CONSENSUS VOTE  the phase-2 rules read the league's own per-ball
//                       vote. The caller records the base rules' lines
//                       (each fold's, and the next draw's); the phase-2
//                       prepares read the assembled vote.
//   WHY THESE SIX       lineFacts — the facts behind a line (carry from the
//                       last draw, sum band, shape, longest run, longest
//                       wait), read off the era draws alone; every table row
//                       carries the string, and the gate re-derives it.
//
// scripts/league-build.mjs (the build) and scripts/verify-data.mjs (the
// fresh-pick gate) both import this module, so the gate recomputes a current
// pick through exactly the specs the build evaluates, and both derive the
// archive's rolling hashes from the one function here. Nothing in this module
// reads or writes the evaluation cache, an artifact, or the network.
import { createHash } from "node:crypto";
import { WARMUP_DRAWS, generateLine } from "./league-eval.mjs";
import { filterEra, nextDrawDateIso } from "./analysis.mjs";
import { memoisedPrepare } from "./platform/context.mjs";
import { BASE_FAMILIES, PHASE2_FAMILIES } from "./families.mjs";
import { buildCrossPanelContext } from "./cross-panel-rules.mjs";
import { freezeBandRates } from "./matchrate-rules.mjs";
import { sequencePrepare } from "./sequence-dynamics-rules.mjs";

/** Stable serialization of one draw — the unit the rolling prefix hash covers. */
const drawBytes = (draw) => JSON.stringify([draw.draw, draw.date, draw.numbers, draw.additional ?? null, draw.prizes ?? null]);

/**
 * The rolling SHA-256 hashes of the archive, in file order — the one
 * derivation of both, shared by the build and the gate:
 *
 *   prefixes.get(n)  hash of every draw THROUGH n, n itself included. That is
 *                    deliberate and load-bearing: a fold entry stores the
 *                    grade against draw n (matched count, prize group), so a
 *                    correction to n's own numbers must invalidate it. Never
 *                    "fix" this to exclude n — the fold cache validates a
 *                    (strategy, draw) entry against this hash.
 *   archiveHash      hash after the LAST archived draw. The current pick
 *                    depends on every draw, so its cache entry carries this.
 *
 * Throws on an empty archive: a hash that validates nothing must never reach
 * the cache.
 */
export const archiveHashes = (draws) => {
    const prefixes = new Map();
    let rolling = "";
    for (const draw of draws) {
        prefixes.set(draw.draw, (rolling = createHash("sha256").update(rolling + drawBytes(draw)).digest("hex").slice(0, 16)));
    }
    if (!rolling) throw new Error("league cache: the whole-archive hash is empty — current picks cannot be cached");
    return { prefixes, archiveHash: rolling };
};

/**
 * Assemble the league from the FULL draw archive (both ball pools), exactly
 * as `npm run league` evaluates it.
 *
 * Throws when the 6/49 era is too short to grade, or when two specs share an
 * id, a name or a description.
 */
export const assembleLeague = (draws) => {
    const era = filterEra(draws);
    if (era.length < WARMUP_DRAWS + 12) throw new Error(`era too short after warm-up: ${era.length}`);
    const foldStart = WARMUP_DRAWS;
    const foldEnd = era.length;
    const nextDrawNo = era[era.length - 1].draw + 1;
    const nextTarget = { draw: nextDrawNo, date: nextDrawDateIso(era[era.length - 1].date) };

    // The desk and match-rate desks read the FULL archive — both ball pools —
    // not just the 6/49 era. Their per-fold contexts are memoised per target
    // draw; the skip-band table is frozen once on the first 400 archived
    // draws, exactly as its document specifies.
    const sorted = [...draws].sort((a, b) => a.draw - b.draw);
    const boundaryDraw = era[0].draw;
    freezeBandRates(sorted);
    // The fold-invariant environment handed to every family prepare via
    // evaluateStrategy's prepareEnv: the FULL sorted archive (both ball
    // pools — the desk and match-rate desks read it) and the 6/49 era
    // boundary. Family prepares memoise themselves; nothing here rebuilds
    // per fold.
    const env = { sorted, boundaryDraw };

    // Every spec derives from the family registry: one row tuple → one spec,
    // with the family's own prepare (memoised inside the family module).
    const specsOf = (family, prepare) =>
        family.rows.map(([id, name, rowFamily, description]) => ({
            id,
            name,
            family: rowFamily,
            description,
            rule: family.rules[id],
            prepare,
        }));
    const baseSpecs = BASE_FAMILIES.flatMap((family) => specsOf(family, family.prepare));

    // The phase-2 families read the league's own vote, so they run in a
    // second phase: once every base rule has produced its line for a fold,
    // the consensus for that fold is known and the contrarian strategies can
    // fade it. Vote assembly lives here because it owns the phase-2 runtime
    // state (the recorded base picks); a family only declares which vote
    // context kind it wants.
    const picksByDraw = new Map();
    const voteMemo = new Map();
    const votesFor = (drawNo) => {
        let votes = voteMemo.get(drawNo);
        if (!votes) {
            votes = new Uint16Array(49);
            for (const pick of picksByDraw.get(drawNo) ?? []) for (const n of pick) votes[n - 1] += 1;
            voteMemo.set(drawNo, votes);
        }
        return votes;
    };
    const nowVotes = new Uint16Array(49);
    const votePrepares = {
        crossPanel: memoisedPrepare((prior, target) =>
            buildCrossPanelContext(prior, target, target.draw === nextDrawNo ? nowVotes : votesFor(target.draw)),
        ),
        // fusionConsensus reads the sequence context AND the fold's league
        // votes; the sequence family's shared memo supplies one build per draw.
        fusion: memoisedPrepare((prior, target) => ({
            seq: sequencePrepare(prior, target),
            votes: target.draw === nextDrawNo ? nowVotes : votesFor(target.draw),
        })),
    };
    const crossPanelSpecs = PHASE2_FAMILIES.flatMap((family) =>
        specsOf(
            family,
            typeof family.votes === "function"
                ? (prior, target, prepareEnv) => family.votes(prior, target, votesFor(target.draw), prepareEnv)
                : votePrepares[family.votes],
        ),
    );

    const specs = [...baseSpecs, ...crossPanelSpecs];
    const ids = new Set(specs.map((s) => s.id));
    if (ids.size !== specs.length) {
        for (const s of specs) {
            if (ids.has(s.id)) throw new Error(`duplicate strategy id: ${s.id}`);
        }
    }
    // Two rows with the same name or the same description are the same rule
    // written twice — verify:data fails on them, so catch it here first.
    for (const field of ["name", "description"]) {
        const seen = new Set();
        for (const s of specs) {
            if (seen.has(s[field])) throw new Error(`duplicate strategy ${field}: "${s[field]}" (${s.id})`);
            seen.add(s[field]);
        }
    }
    // The Phase-2 consensus rules read the base rules' fold lines, so their
    // results depend on WHICH base rules exist. The base set's fingerprint
    // scopes their cache entries: when a base rule is added or removed the
    // hash changes and the Phase-2 folds recompute, while the base rules'
    // own entries keep their exact keys and stay cache hits.
    const baseSetHash = createHash("sha256")
        .update(baseSpecs.map((s) => s.id).sort().join(","))
        .digest("hex")
        .slice(0, 8);

    // The consensus vote, fed by the caller in the league's phase order:
    // every base rule's fold lines, then every base rule's next-draw line,
    // and only then may a phase-2 pick be computed.
    const vote = {
        /** Record one base rule's line for an archived fold. */
        recordFoldPick: (drawNo, pick) => {
            let list = picksByDraw.get(drawNo);
            if (!list) {
                list = [];
                picksByDraw.set(drawNo, list);
            }
            list.push(pick);
        },
        /** Record one base rule's line for the next draw. */
        recordCurrentPick: (pick) => {
            for (const n of pick) nowVotes[n - 1] += 1;
        },
    };

    return {
        era,
        foldStart,
        foldEnd,
        nextDrawNo,
        nextTarget,
        env,
        baseSpecs,
        crossPanelSpecs,
        specs,
        baseSetHash,
        vote,
    };
};

/**
 * The line `spec` plays for the next draw, computed by its rule from the
 * archive alone — no cache. It is the same call evaluateStrategy makes when
 * the next-pick cache has no valid entry, so it is what a cached pick must
 * agree with.
 *
 * A phase-2 spec reads the current consensus: every base rule's next-draw
 * line must be recorded (`vote.recordCurrentPick`) before it is computed —
 * `currentPicksFromRules` does that in the league's phase order.
 */
export const currentPickFromRules = (spec, assembly) =>
    generateLine(
        spec.id,
        spec.rule,
        assembly.era,
        assembly.nextTarget,
        spec.prepare ? spec.prepare(assembly.era, assembly.nextTarget, assembly.env) : undefined,
    );

/**
 * Every rule's next-draw line, computed from the archive alone — the base
 * league first (its lines are the current consensus the phase-2 rules
 * read), then the phase-2 rules. Returns a Map of spec id → pick.
 *
 * `lineFor(spec, cacheFreePick)` may return the line a base rule stands for
 * instead of its cache-free one. verify:data uses it to put the line the
 * build recorded back into the vote for a rule that is not reproducible
 * across processes, so the phase-2 rules read the vote the build read. Every
 * base rule's cache-free line is still computed first, in the build's order:
 * some rules keep per-process state and would answer differently otherwise.
 */
export const currentPicksFromRules = (assembly, lineFor) => {
    const picks = new Map();
    for (const spec of assembly.baseSpecs) {
        const cacheFree = currentPickFromRules(spec, assembly);
        const pick = lineFor ? lineFor(spec, cacheFree) : cacheFree;
        picks.set(spec.id, pick);
        assembly.vote.recordCurrentPick(pick);
    }
    for (const spec of assembly.crossPanelSpecs) picks.set(spec.id, currentPickFromRules(spec, assembly));
    return picks;
};

// ---------------------------------------------------------------------------
// Why these six — the facts behind a line, read off the archive
// ---------------------------------------------------------------------------

/** Every ball two digits, the way the site prints them. */
const ball = (n) => String(n).padStart(2, "0");

/** "38" / "38 and 39" / "16, 38 and 39". */
const list = (items) => (items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

/**
 * The modal sum band analysis.json publishes ("150-159") as { lo, hi } — the
 * inclusive bounds of the analysis's own bucket. Throws on anything else: a
 * band the build cannot read must fail the build, not print a wrong fact.
 */
export const parseSumBand = (modalRange) => {
    const match = /^(\d+)-(\d+)$/.exec(String(modalRange ?? ""));
    if (!match) throw new Error(`analysis.json sum.modalRange is not a "lo-hi" band: ${JSON.stringify(modalRange)}`);
    const lo = Number(match[1]);
    const hi = Number(match[2]);
    if (lo > hi) throw new Error(`analysis.json sum.modalRange runs backwards: ${modalRange}`);
    return { lo, hi };
};

const RUN_WORDS = ["", "one", "two", "three", "four", "five", "six"];

/**
 * One plain line of facts per row — why tonight's line looks the way it does,
 * read off the archive alone. Pure: no cache, no artifact, no clock, so the
 * build and the gate derive the same string from the same three inputs.
 *
 *   pick      the line a rule plays for the next draw, in any order
 *   eraDraws  the archived 6/49-era draws strictly before the next draw, ascending
 *   sumBand   { lo, hi } — the modal sum band (parseSumBand)
 *
 * Five facts joined by " · ", every ball two digits:
 *   carry  the picked balls among the most recent draw's six winning numbers
 *   sum    the line's sum against the most common band (the analysis's
 *          single modal bucket — about one draw in eight, so not "the
 *          common" one)
 *   shape  how many balls are odd, how many are low (1–24)
 *   runs   the longest run of consecutive balls — the lowest run wins a tie
 *   wait   the picked ball that has waited longest since it last appeared,
 *          in draws from the end of the era (the lower ball wins a tie;
 *          "never drawn" if it never did)
 *
 * Throws on an empty pick or an empty archive: there is no honest sentence
 * to write for either.
 */
export const lineFacts = (pick, eraDraws, sumBand) => {
    if (!Array.isArray(pick) || pick.length === 0) throw new Error("lineFacts: the pick holds no balls");
    if (!Array.isArray(eraDraws) || eraDraws.length === 0) throw new Error("lineFacts: no archived draws before the pick");
    const sorted = [...pick].sort((a, b) => a - b);
    const balls = sorted.map(ball);
    const last = eraDraws[eraDraws.length - 1];

    const carries = sorted.filter((n) => last.numbers.includes(n)).map(ball);
    const carry =
        carries.length === 0 ? `no carry from draw #${last.draw}` : `carries ${list(carries)} from draw #${last.draw}`;

    const sum = sorted.reduce((total, n) => total + n, 0);
    const place = sum > sumBand.hi ? "above" : sum < sumBand.lo ? "below" : "inside";
    const sumFact = `sum ${sum}, ${place} the most common ${sumBand.lo}-${sumBand.hi} band`;

    const shape = `${sorted.filter((n) => n % 2 === 1).length} odd, ${sorted.filter((n) => n <= 24).length} low`;

    // The longest run of consecutive balls; a later run of the same length
    // never replaces an earlier one, so the lowest run is the one named.
    let runAt = 0;
    let bestAt = 0;
    let bestLength = 1;
    for (let i = 1; i < sorted.length; i += 1) {
        if (sorted[i] !== sorted[i - 1] + 1) runAt = i;
        if (i - runAt + 1 > bestLength) {
            bestAt = runAt;
            bestLength = i - runAt + 1;
        }
    }
    const run = balls.slice(bestAt, bestAt + bestLength).join("-");
    const runs =
        bestLength >= 3 ? `run of ${RUN_WORDS[bestLength]} ${run}` : bestLength === 2 ? `adjacent pair ${run}` : "no adjacent numbers";

    // Draws since a ball last appeared, from the end of the era — the same
    // skip figure analysis.json's lastSeen and the card's Skip row carry.
    const waitOf = (n) => {
        for (let i = eraDraws.length - 1; i >= 0; i -= 1) if (eraDraws[i].numbers.includes(n)) return eraDraws.length - 1 - i;
        return null;
    };
    let waitBall = sorted[0];
    let waitDraws = waitOf(waitBall);
    for (const n of sorted.slice(1)) {
        const waited = waitOf(n);
        if (waited === null ? waitDraws !== null : waitDraws !== null && waited > waitDraws) {
            waitBall = n;
            waitDraws = waited;
        }
    }
    const wait = `longest wait ${ball(waitBall)} (${waitDraws === null ? "never drawn" : `${waitDraws} draw${waitDraws === 1 ? "" : "s"}`})`;

    return [carry, sumFact, shape, runs, wait].join(" · ");
};
