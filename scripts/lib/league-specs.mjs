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
//
// scripts/league-build.mjs (the build) and scripts/verify-data.mjs (the
// fresh-pick gate) both import this module, so the gate recomputes a current
// pick through exactly the specs the build evaluates. Nothing here reads or
// writes the evaluation cache, an artifact, or the network.
import { createHash } from "node:crypto";
import { WARMUP_DRAWS, generateLine } from "./league-eval.mjs";
import { filterEra, nextDrawDateIso } from "./analysis.mjs";
import { memoisedPrepare } from "./platform/context.mjs";
import { BASE_FAMILIES, PHASE2_FAMILIES } from "./families.mjs";
import { buildCrossPanelContext } from "./cross-panel-rules.mjs";
import { freezeBandRates } from "./matchrate-rules.mjs";
import { sequencePrepare } from "./sequence-dynamics-rules.mjs";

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
 */
export const currentPicksFromRules = (assembly) => {
    const picks = new Map();
    for (const spec of assembly.baseSpecs) {
        const pick = currentPickFromRules(spec, assembly);
        picks.set(spec.id, pick);
        assembly.vote.recordCurrentPick(pick);
    }
    for (const spec of assembly.crossPanelSpecs) picks.set(spec.id, currentPickFromRules(spec, assembly));
    return picks;
};
