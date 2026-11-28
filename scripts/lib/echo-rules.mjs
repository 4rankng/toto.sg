// toto.sg — Echo & Lattice family (owner brainstorm 2026-11-28).
// Ten new line generators, every one derived from DRAW HISTORY ONLY
// (owner rule 2026-11-26: all strategies must generate from history).
// Walk-forward safe: rules read `prior` (draws strictly before target)
// and never touch the target draw. All sampling tie-breaks run through
// the league rng (deterministic per id + draw).
const POOL = 49;
const PICKS = 6;

const sorted = (xs) => [...xs].sort((a, b) => a - b);
const uniq = (xs) => [...new Set(xs)];

const lastSeen = (prior) => {
    const ls = new Array(POOL).fill(-1);
    for (let t = 0; t < prior.length; t += 1) for (const b of prior[t].numbers) ls[b - 1] = t;
    return ls;
};
const freq = (prior, w) => {
    const f = new Array(POOL).fill(0);
    const start = Math.max(0, prior.length - w);
    for (let t = start; t < prior.length; t += 1) for (const b of prior[t].numbers) f[b - 1] += 1;
    return f;
};
const top6 = (score) =>
    [...score.keys()].sort((x, y) => score[y] - score[x] || x - y).slice(0, 6)
        .sort((a, b) => a - b).map((i) => i + 1);

// 1. Echo-N: replay the winning line from exactly N draws back.
const echoN = (prior, N) => {
    const t = prior.length - 1 - N;
    if (t < 0) return sorted(prior[0].numbers);
    return sorted(prior[t].numbers);
};

// 2. Mirror: complement of the previous draw (49 - ball).
const mirrorLine = (prior) => {
    const prev = prior[prior.length - 1].numbers;
    const m = uniq(prev.map((b) => 49 - b).filter((b) => b >= 1 && b <= 49));
    if (m.length >= PICKS) return sorted(m.slice(0, 6));
    // fill remainder with the most overdue balls
    const ls = lastSeen(prior);
    const rem = [...Array(POOL).keys()].filter((j) => !m.includes(j + 1))
        .sort((a, b) => ls[a] - ls[b]);
    return sorted([...m, ...rem.map((j) => j + 1)].slice(0, 6));
};

// 3. Rotate-13: previous draw's balls shifted by 13 (mod 49).
const rotateLine = (prior) => {
    const prev = prior[prior.length - 1].numbers;
    const r = uniq(prev.map((b) => ((b - 1 + 13) % 49) + 1));
    if (r.length >= PICKS) return sorted(r.slice(0, 6));
    const ls = lastSeen(prior);
    const rem = [...Array(POOL).keys()].filter((j) => !r.includes(j + 1))
        .sort((a, b) => ls[a] - ls[b]);
    return sorted([...r, ...rem.map((j) => j + 1)].slice(0, 6));
};

// 4. Recency comb: order balls by last appearance, take every 6th from rank 2.
const recencyComb = (prior) => {
    const ls = lastSeen(prior);
    const order = [...Array(POOL).keys()].sort((a, b) => ls[a] - ls[b]);
    const picks = [];
    for (let k = 2; picks.length < 6 && k < order.length; k += 6) picks.push(order[k] + 1);
    return sorted(picks);
};

// 5. Sum-band sampler: target the EWMA of recent draw sums, build the line
//    greedily from frequency-ranked balls toward that sum.
const sumBandLine = (prior, rng) => {
    let ew = 0, w = 0;
    for (let t = prior.length - 1; t >= Math.max(0, prior.length - 20); t -= 1) {
        const s = prior[t].numbers.reduce((a, b) => a + b, 0);
        const hw = Math.pow(0.9, prior.length - 1 - t);
        ew += s * hw; w += hw;
    }
    const target = Math.round(ew / (w || 1));
    const f = freq(prior, 200);
    const order = [...Array(POOL).keys()].sort((a, b) => f[b] - f[a] || (rng() - 0.5));
    const line = [];
    let s = 0;
    for (const j of order) {
        const b = j + 1;
        if (line.length === 5) {
            // last pick: closest to remaining gap
            const need = target - s;
            let best = null, bd = 1e9;
            for (const j2 of order) {
                const b2 = j2 + 1;
                if (line.includes(b2)) continue;
                const d = Math.abs(b2 - need);
                if (d < bd || (d === bd && rng() < 0.5)) { bd = d; best = b2; }
            }
            if (best) line.push(best);
            break;
        }
        line.push(b); s += b;
    }
    return sorted(line.slice(0, 6));
};

// 6. Pair-graph walk: start from the previous draw's first ball, hop to the
//    strongest co-occurrence partner, 6 steps.
const pairWalkLine = (prior) => {
    const n = prior.length;
    const co = Array.from({ length: POOL }, () => new Array(POOL).fill(0));
    const start = Math.max(0, n - 300);
    for (let t = start; t < n; t += 1) {
        const b = prior[t].numbers;
        for (const x of b) for (const y of b) co[x - 1][y - 1] += 1;
    }
    const prev = prior[n - 1].numbers;
    const line = [prev[0]];
    let cur = prev[0];
    while (line.length < 6) {
        let best = -1, bv = -1;
        for (let j = 0; j < POOL; j += 1) {
            if (line.includes(j + 1)) continue;
            const v = co[cur - 1][j];
            if (v > bv) { bv = v; best = j + 1; }
        }
        if (best < 0) break;
        line.push(best);
        cur = best;
    }
    if (line.length < 6) {
        const ls = lastSeen(prior);
        const rem = [...Array(POOL).keys()].filter((j) => !line.includes(j + 1))
            .sort((a, b) => ls[a] - ls[b]);
        while (line.length < 6) line.push(rem.shift() + 1);
    }
    return sorted(line);
};

// 7. Gap-harmonic: balls whose current gap is closest to 2x their own
//    historical median gap (cycle-phase "due on their own rhythm").
const gapHarmonicLine = (prior) => {
    const ls = lastSeen(prior);
    const score = new Array(POOL).fill(1e9);
    for (let j = 0; j < POOL; j += 1) {
        const gaps = [];
        let prevT = -1;
        for (let t = 0; t < prior.length; t += 1) {
            if (prior[t].numbers.includes(j + 1)) {
                if (prevT >= 0) gaps.push(t - prevT);
                prevT = t;
            }
        }
        if (gaps.length === 0) continue;
        gaps.sort((a, b) => a - b);
        const med = gaps[Math.floor(gaps.length / 2)];
        const gap = ls[j] === -1 ? prior.length : prior.length - 1 - ls[j];
        score[j] = Math.abs(gap - 2 * med);
    }
    return top6(score);
};

// 8. Lag-3 membership blend: weighted membership of the last three draws.
const lag3Blend = (prior) => {
    const score = new Array(POOL).fill(0);
    const wts = [0.5, 0.3, 0.2];
    for (let k = 0; k < 3; k += 1) {
        const t = prior.length - 1 - k;
        if (t < 0) break;
        for (const b of prior[t].numbers) score[b - 1] += wts[k];
    }
    return top6(score);
};

// 9. Digit mode: most common last digits over the last 30 draws; pick balls
//    carrying them, spread across magnitudes.
const digitModeLine = (prior) => {
    const dc = new Array(10).fill(0);
    for (let t = Math.max(0, prior.length - 30); t < prior.length; t += 1) {
        for (const b of prior[t].numbers) dc[b % 10] += 1;
    }
    const digits = [...dc.keys()].sort((a, b) => dc[b] - dc[a]).slice(0, 3);
    const cand = [...Array(POOL).keys()].filter((j) => digits.includes((j + 1) % 10));
    // stratify by magnitude: one from each sextile of the candidate list
    const out = [];
    const step = Math.max(1, Math.floor(cand.length / 6));
    for (let k = 0; out.length < 6 && k < cand.length; k += step) out.push(cand[k] + 1);
    let i = 0;
    while (out.length < 6 && i < cand.length) { if (!out.includes(cand[i] + 1)) out.push(cand[i] + 1); i += 1; }
    return sorted(out);
};

// 10. Anti-neighbor: drop the last draw's balls AND their +/-1 neighbours,
//     then play the hottest of what remains.
const antiNeighborLine = (prior) => {
    const prev = prior[prior.length - 1].numbers;
    const blocked = new Set();
    for (const b of prev) { blocked.add(b); blocked.add(b - 1); blocked.add(b + 1); }
    const f = freq(prior, 50);
    const score = new Array(POOL).fill(-1e9);
    for (let j = 0; j < POOL; j += 1) if (!blocked.has(j + 1)) score[j] = f[j];
    return top6(score);
};

export const ECHO_RULES = {
    echo52: (p) => echoN(p, 52),
    echo104: (p) => echoN(p, 104),
    latticeMirror: (p) => mirrorLine(p),
    latticeRotate13: (p) => rotateLine(p),
    recencyComb: (p) => recencyComb(p),
    sumBandSampler: (p, t, rng) => sumBandLine(p, rng),
    pairGraphWalk: (p) => pairWalkLine(p),
    gapHarmonic: (p) => gapHarmonicLine(p),
    lag3Blend: (p) => lag3Blend(p),
    digitMode: (p) => digitModeLine(p),
    antiNeighbor: (p) => antiNeighborLine(p),
};

export const ECHO_STRATEGIES = [
    ["echo52", "Echo 52 (half-year replay)", "Echo & Lattice", "Replays the winning line from exactly 52 draws back — history literally repeating on the half-year cycle."],
    ["echo104", "Echo 104 (year replay)", "Echo & Lattice", "Replays the winning line from exactly 104 draws back — the annual echo."],
    ["latticeMirror", "Mirror Complement", "Echo & Lattice", "Plays the complement of the previous draw: each ball mapped to 49 minus itself."],
    ["latticeRotate13", "Rotate +13", "Echo & Lattice", "Shifts every ball of the previous draw up by 13, wrapping around the 49-ball board."],
    ["recencyComb", "Recency Comb", "Echo & Lattice", "Ranks all 49 balls by time since last appearance and plays every 6th from rank 2 — a spread across the recency ladder."],
    ["sumBandSampler", "Sum-Target Builder", "Echo & Lattice", "Targets the exponentially-weighted average of recent draw sums, then greedily builds six frequency-ranked balls that add up to it."],
    ["pairGraphWalk", "Pair-Graph Walk", "Echo & Lattice", "Starts at the previous draw's first ball and walks six hops, each to the ball it has co-appeared with most over the last 300 draws."],
    ["gapHarmonic", "Gap-Harmonic Phase", "Echo & Lattice", "Plays the six balls whose current absence is closest to twice their own historical median gap — each ball due on its own rhythm."],
    ["lag3Blend", "Lag-3 Membership Blend", "Echo & Lattice", "Scores every ball by weighted membership in the last three draws (0.5/0.3/0.2) and plays the top six."],
    ["digitMode", "Last-Digit Mode", "Echo & Lattice", "Takes the three most common last digits of the past 30 draws and plays six balls carrying them, spread across the board."],
    ["antiNeighbor", "Anti-Neighbour Hot", "Echo & Lattice", "Blocks the previous draw's balls and their immediate board neighbours, then plays the six hottest of what remains."],
];

import { defineFamily } from "./platform/family.mjs";
export const ECHO_FAMILY = defineFamily({ rules: ECHO_RULES, rows: ECHO_STRATEGIES });
