// toto.sg — Resonance & Recall family (brainstorm batch 2, owner 2026-11-28).
// Eight more history-derived generators. Walk-forward safe: prior only,
// deterministic sampling via the league rng.
const POOL = 49;
const PICKS = 6;

const sorted = (xs) => [...xs].sort((a, b) => a - b);
const freq = (prior, w) => {
    const f = new Array(POOL).fill(0);
    for (let t = Math.max(0, prior.length - w); t < prior.length; t += 1)
        for (const b of prior[t].numbers) f[b - 1] += 1;
    return f;
};
const top6 = (score) =>
    [...score.keys()].sort((x, y) => score[y] - score[x] || x - y).slice(0, 6)
        .sort((a, b) => a - b).map((i) => i + 1);

// 1. k-NN successor: find the 25 past draws most similar to the LAST draw
//    (by ball overlap), then play the balls that most often followed them.
const knnSuccessor = (prior) => {
    const last = new Set(prior[prior.length - 1].numbers);
    const sims = [];
    for (let t = 0; t < prior.length - 1; t += 1) {
        const s = new Set(prior[t].numbers);
        let ov = 0;
        for (const b of s) if (last.has(b)) ov += 1;
        sims.push([ov, t]);
    }
    sims.sort((a, b) => b[0] - a[0]);
    const K = Math.min(25, sims.length);
    const score = new Array(POOL).fill(0);
    for (let k = 0; k < K; k += 1) {
        const tNext = sims[k][1] + 1;
        if (tNext < prior.length) for (const b of prior[tNext].numbers) score[b - 1] += 1;
    }
    return top6(score);
};

// 2. Repeat riders: keep the two most frequent of the last draw's balls,
//    fill the rest with the hottest non-repeaters.
const repeatRiders = (prior) => {
    const prev = prior[prior.length - 1].numbers;
    const f = freq(prior, 200);
    const keep = sorted([...prev].sort((a, b) => f[b - 1] - f[a - 1]).slice(0, 2));
    const rest = [...Array(POOL).keys()]
        .filter((j) => !prev.includes(j + 1))
        .sort((a, b) => f[b] - f[a]);
    return sorted([...keep, ...rest.slice(0, 4).map((j) => j + 1)]);
};

// 3. Cold-streak breaker: balls whose current absence EXCEEDS their own
//    historical maximum gap — colder than they have ever been.
const coldStreakBreaker = (prior) => {
    const n = prior.length;
    const score = new Array(POOL).fill(-1e9);
    for (let j = 0; j < POOL; j += 1) {
        const appear = [];
        for (let t = 0; t < n; t += 1) if (prior[t].numbers.includes(j + 1)) appear.push(t);
        if (appear.length < 3) continue;
        let maxGap = 0;
        for (let i = 1; i < appear.length; i += 1) maxGap = Math.max(maxGap, appear[i] - appear[i - 1]);
        const gap = n - 1 - appear[appear.length - 1];
        score[j] = gap - maxGap; // higher = further past own record
    }
    return top6(score);
};

// 4. Odd/even oscillator: last draw odd-heavy -> play even-heavy now
//    (and vice versa), filled by frequency.
const evenOddOscillator = (prior) => {
    const prev = prior[prior.length - 1].numbers;
    const oddPrev = prev.filter((b) => b % 2 === 1).length;
    const wantEven = oddPrev >= 4; // react to odd-heavy with even-heavy
    const f = freq(prior, 100);
    const pool = [...Array(POOL).keys()].filter((j) => ((j + 1) % 2 === 0) === wantEven);
    const pick = pool.sort((a, b) => f[b] - f[a]).slice(0, 5).map((j) => j + 1);
    const other = [...Array(POOL).keys()].filter((j) => ((j + 1) % 2 === 0) !== wantEven)
        .sort((a, b) => f[b] - f[a]);
    return sorted([...pick, other[0] + 1]);
};

// 5. Decade-shape matcher: modal decade histogram of the last 50 draws;
//    sample that many balls from each decade by frequency.
const decadeShapeMatcher = (prior) => {
    const hist = new Array(5).fill(0);
    for (let t = Math.max(0, prior.length - 50); t < prior.length; t += 1)
        for (const b of prior[t].numbers) hist[Math.floor((b - 1) / 10)] += 1;
    const f = freq(prior, 100);
    const shape = [0, 0, 0, 0, 0];
    let total = 0;
    for (let d = 0; d < 5; d += 1) total += hist[d];
    for (let d = 0; d < 5; d += 1) shape[d] = Math.round((hist[d] / (total || 1)) * 6);
    let ssum = shape.reduce((a, b) => a + b, 0);
    while (ssum > 6) { shape[shape.indexOf(Math.max(...shape))] -= 1; ssum -= 1; }
    while (ssum < 6) { shape[shape.indexOf(Math.min(...shape))] += 1; ssum += 1; }
    const out = [];
    for (let d = 0; d < 5; d += 1) {
        const members = [...Array(POOL).keys()].filter((j) => Math.floor(j / 10) === d)
            .sort((a, b) => f[b] - f[a]);
        for (let k = 0; k < shape[d] && k < members.length; k += 1) out.push(members[k] + 1);
    }
    let i = 0;
    const allSorted = [...Array(POOL).keys()].sort((a, b) => f[b] - f[a]);
    while (out.length < 6 && i < allSorted.length) {
        if (!out.includes(allSorted[i] + 1)) out.push(allSorted[i] + 1);
        i += 1;
    }
    return sorted(out.slice(0, 6));
};

// 6. Span matcher: target the modal span (max-min) of the era, build the
//    line by anchoring the hottest ball and stretching to the target.
const spanMatcher = (prior, rng) => {
    const spans = prior.slice(-200).map((d) => Math.max(...d.numbers) - Math.min(...d.numbers));
    spans.sort((a, b) => a - b);
    const target = spans[Math.floor(spans.length / 2)];
    const f = freq(prior, 100);
    const anchorIdx = [...Array(POOL).keys()].sort((a, b) => f[b] - f[a] || rng() - 0.5)[0];
    const anchor = anchorIdx + 1;
    const lo = Math.max(1, anchor - Math.floor(target / 2));
    const hi = Math.min(49, lo + target);
    const windowBalls = [];
    for (let b = lo; b <= hi; b += 1) if (b !== anchor) windowBalls.push(b);
    windowBalls.sort((a, b) => f[b - 1] - f[a - 1] || rng() - 0.5);
    return sorted([anchor, ...windowBalls.slice(0, 5)]);
};

// 7. Position-ladder sampler: each sorted slot (1st..6th smallest) has an
//    empirical range across history; sample one ball per slot.
const positionLadder = (prior, rng) => {
    const slots = [[], [], [], [], [], []];
    for (let t = Math.max(0, prior.length - 400); t < prior.length; t += 1) {
        const ln = sorted(prior[t].numbers);
        for (let k = 0; k < 6; k += 1) slots[k].push(ln[k]);
    }
    const out = [];
    for (let k = 0; k < 6; k += 1) {
        const s = slots[k].sort((a, b) => a - b);
        let b = s[Math.floor(rng() * s.length)];
        let guard = 0;
        while (out.includes(b) && guard < 30) { b = s[Math.floor(rng() * s.length)]; guard += 1; }
        out.push(b);
    }
    return sorted(out);
};

// 8. Hot-pair union: the three most frequent disjoint ball pairs of the
//    last 200 draws, played together.
const hotPairUnion = (prior) => {
    const co = Array.from({ length: POOL }, () => new Array(POOL).fill(0));
    const start = Math.max(0, prior.length - 200);
    for (let t = start; t < prior.length; t += 1) {
        const b = prior[t].numbers;
        for (const x of b) for (const y of b) co[x - 1][y - 1] += 1;
    }
    const pairs = [];
    for (let a = 0; a < POOL; a += 1) for (let b = a + 1; b < POOL; b += 1) pairs.push([co[a][b], a + 1, b + 1]);
    pairs.sort((x, y) => y[0] - x[0]);
    const used = new Set();
    const out = [];
    for (const [, x, y] of pairs) {
        if (used.has(x) || used.has(y)) continue;
        out.push(x, y); used.add(x); used.add(y);
        if (out.length >= 6) break;
    }
    const f = freq(prior, 100);
    const rem = [...Array(POOL).keys()].filter((j) => !used.has(j + 1)).sort((a, b) => f[b] - f[a]);
    while (out.length < 6) out.push(rem.shift() + 1);
    return sorted(out);
};

export const RESONANCE_RULES = {
    knnSuccessor: (p) => knnSuccessor(p),
    repeatRiders: (p) => repeatRiders(p),
    coldStreakBreaker: (p) => coldStreakBreaker(p),
    evenOddOscillator: (p) => evenOddOscillator(p),
    decadeShapeMatcher: (p) => decadeShapeMatcher(p),
    spanMatcher: (p, t, rng) => spanMatcher(p, rng),
    positionLadder: (p, t, rng) => positionLadder(p, rng),
    hotPairUnion: (p) => hotPairUnion(p),
};

export const RESONANCE_STRATEGIES = [
    ["knnSuccessor", "Nearest-Draw Successor", "Resonance & Recall", "Finds the 25 past draws most similar to the last one (by ball overlap) and plays the six balls that most often came up in the draws immediately after them."],
    ["repeatRiders", "Repeat Riders", "Resonance & Recall", "Keeps the two most frequent balls from the previous draw and fills the other four slots with the hottest non-repeaters."],
    ["coldStreakBreaker", "Own-Record Cold Breaker", "Resonance & Recall", "Plays the six balls whose current absence is furthest past their own historical maximum gap — colder than they have ever been before."],
    ["evenOddOscillator", "Odd-Even Oscillator", "Resonance & Recall", "After an odd-heavy draw it plays an even-heavy line (and vice versa), filling slots by frequency."],
    ["decadeShapeMatcher", "Decade-Shape Matcher", "Resonance & Recall", "Copies the modal decade histogram of the last 50 draws, taking that many frequency-ranked balls from each decade."],
    ["spanMatcher", "Span-Target Anchor", "Resonance & Recall", "Anchors on the hottest ball and stretches the line to the median span of the last 200 draws."],
    ["positionLadder", "Position-Ladder Sampler", "Resonance & Recall", "Each sorted slot (1st to 6th smallest) is sampled from its own empirical value distribution over the last 400 draws."],
    ["hotPairUnion", "Hot-Pair Union", "Resonance & Recall", "Plays the union of the three most frequent disjoint ball pairs of the last 200 draws."],
];

import { defineFamily } from "./platform/family.mjs";
export const RESONANCE_FAMILY = defineFamily({ rules: RESONANCE_RULES, rows: RESONANCE_STRATEGIES });
