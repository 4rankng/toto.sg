// toto.sg — number-board indicator lenses and draw anatomy.
import {
    type Analysis,
    type Draw,
    type StrategiesFile,
    drawLowCount,
    drawOddCount,
    drawSum,
} from "./data";
import { PICKS, POOL } from "./insights-stats";

/* ------------------------------------------------------------------ *
 * Types
 * ------------------------------------------------------------------ */

export interface BoardLens {
    id: string;
    label: string;
    counts: number[];
    expected: number;
    draws: number;
    displayValues?: string[];
    zScores?: number[];
    summary: string;
}

export interface DrawAnatomy {
    sum: number;
    oddCount: number;
    highCount: number;
    span: number;
    acValue: number;
    distinctTails: number;
    digitalRoot: number;
    consecutivePairs: number;
    birthdayCount: number;
    doubleCalendarCount: number;
    repeatsFromPrev: number;
    additionalPromoted: boolean;
    neighborHits: number;
    g3Share: number | null;
    g3DeltaVsEra: number | null;
    impliedTicketsSold: number | null;
    isRollover: boolean;
    isSoloG1: boolean;
    isSplitG1: boolean;
}

/* ------------------------------------------------------------------ *
 * Small Combinatorial & Line Helpers
 * ------------------------------------------------------------------ */

export function sortAsc(nums: number[]): number[] {
    return [...nums].sort((a, b) => a - b);
}

export function lineAcValue(nums: number[]): number {
    const diffs = new Set<number>();
    for (let i = 0; i < nums.length; i += 1) {
        for (let j = i + 1; j < nums.length; j += 1) {
            diffs.add(Math.abs(nums[i] - nums[j]));
        }
    }
    return Math.max(0, diffs.size - (Math.min(6, nums.length) - 1));
}

/* ------------------------------------------------------------------ *
 * 1. Board Lenses
 * ------------------------------------------------------------------ */

export function computeBoardLenses(eraDraws: Draw[], analysis: Analysis, league?: StrategiesFile): BoardLens[] {
    const eraCount = analysis.coverage.totalDraws;
    const trailingCount = Math.min(50, eraDraws.length);
    const last50Draws = eraDraws.slice(-trailingCount);
    const last10Draws = eraDraws.slice(-10);

    // 1. All Time
    const allCounts = analysis.frequency.all;
    const allExpected = (eraCount * PICKS) / POOL;
    const allSd = Math.sqrt(eraCount * (6 / 49) * (43 / 49));
    const allZ = allCounts.map((c) => (c - allExpected) / allSd);

    // 2. Last 50
    const trailingCounts = new Array(49).fill(0);
    for (const d of last50Draws) {
        for (const n of d.numbers) trailingCounts[n - 1] += 1;
    }
    const trailingExpected = (trailingCount * PICKS) / POOL;
    const trailingSd = Math.sqrt(trailingCount * (6 / 49) * (43 / 49));
    const trailingZ = trailingCounts.map((c) => (c - trailingExpected) / trailingSd);

    // 3. 10-Draw Surge
    const surge10Counts = new Array(49).fill(0);
    for (const d of last10Draws) {
        for (const n of d.numbers) surge10Counts[n - 1] += 1;
    }
    const surge10Expected = (10 * PICKS) / POOL; // 1.22
    const surge10Sd = Math.sqrt(10 * (6 / 49) * (43 / 49)); // ~1.03
    const surge10Z = surge10Counts.map((c) => (c - surge10Expected) / surge10Sd);
    const surge10Display = surge10Counts.map((c) => `${c} /10`);

    // 4. Skips / Gap
    const lastSeenMap = new Map<number, number>();
    eraDraws.forEach((draw, idx) => {
        for (const n of draw.numbers) lastSeenMap.set(n, eraDraws.length - 1 - idx);
    });
    const skipCounts = Array.from({ length: 49 }, (_, i) => lastSeenMap.get(i + 1) ?? eraDraws.length);
    const expCycle = 49 / 6; // 8.16
    const skipZ = skipCounts.map((gap) => (gap - expCycle) / expCycle);
    const skipDisplay = skipCounts.map((gap) => `${gap}d`);

    // 5. RSI-14
    const alpha = 1 / 14;
    const expRate = 6 / 49;
    const rsiEma = new Float64Array(49).fill(expRate);
    for (const d of eraDraws) {
        const hitSet = new Set(d.numbers);
        for (let b = 1; b <= 49; b += 1) {
            const hit = hitSet.has(b) ? 1.0 : 0.0;
            rsiEma[b - 1] = (1 - alpha) * rsiEma[b - 1] + alpha * hit;
        }
    }
    const rsiValues = Array.from(rsiEma, (r) => Math.max(0, Math.min(100, Math.round((r / expRate) * 50))));
    const rsiZ = rsiValues.map((v) => (v - 50) / 20);
    const rsiDisplay = rsiValues.map((v) => `${v}`);


    // 6. Bot Votes
    const votes = new Array(49).fill(0);
    const stratTotal = league?.strategies.length ?? 0;
    if (league) {
        for (const s of league.strategies) {
            for (const b of s.currentPick) {
                if (b >= 1 && b <= 49) votes[b - 1] += 1;
            }
        }
    }
    const expVotes = stratTotal > 0 ? (stratTotal * 6) / 49 : 1;
    const voteZ = votes.map((v) => (stratTotal > 0 ? (v - expVotes) / Math.sqrt(expVotes) : 0));
    const voteDisplay = votes.map((v) => `${v}v`);

    return [
        {
            id: "all",
            label: "All time",
            counts: allCounts,
            expected: allExpected,
            draws: eraCount,
            zScores: allZ,
            summary: `All ${eraCount.toLocaleString("en-SG")} draws (6/49 era). Fair expectation: ${allExpected.toFixed(1)} appearances.`,
        },
        {
            id: "trailing",
            label: "Last 50",
            counts: trailingCounts,
            expected: trailingExpected,
            draws: trailingCount,
            zScores: trailingZ,
            summary: `Trailing ${trailingCount} draws. Fair expectation: ${trailingExpected.toFixed(1)} appearances.`,
        },
        {
            id: "surge10",
            label: "10-Draw Surge",
            counts: surge10Counts,
            expected: surge10Expected,
            draws: 10,
            displayValues: surge10Display,
            zScores: surge10Z,
            summary: "Hits in the last 10 draws. Pink indicates 3+ hits (momentum surge).",
        },
        {
            id: "skip",
            label: "Skip / Due",
            counts: skipCounts,
            expected: expCycle,
            draws: eraCount,
            displayValues: skipDisplay,
            zScores: skipZ,
            summary: `Draws missing since last appearance. Average cycle: ${expCycle.toFixed(1)} draws. 24+ is overdue.`,
        },
        {
            id: "rsi14",
            label: "RSI-14",
            counts: rsiValues,
            expected: 50,
            draws: 14,
            displayValues: rsiDisplay,
            zScores: rsiZ,
            summary: "Wilder 14-draw Relative Strength Index normalized to 50 base. <35 oversold (cyan), >65 hot momentum (pink).",
        },
        {
            id: "botVotes",
            label: "Bot Votes",
            counts: votes,
            expected: expVotes,
            draws: stratTotal,
            displayValues: voteDisplay,
            zScores: voteZ,
            summary: `Number of strategies in the league currently picking this ball (out of ${stratTotal} strategies).`,
        },
    ];
}

/* ------------------------------------------------------------------ *
 * 2. Draw Anatomy Breakdown (for History page)
 * ------------------------------------------------------------------ */

export function computeDrawAnatomy(draw: Draw, prevDraw: Draw | null, eraMeanG3: number): DrawAnatomy {
    const s = sortAsc(draw.numbers);
    const sum = drawSum(s);
    const odd = drawOddCount(s);
    const high = drawLowCount(s);
    const span = s[5] - s[0];
    const ac = lineAcValue(s);
    const tails = new Set(s.map((n) => n % 10)).size;
    const digitalRoot = 1 + ((sum - 1) % 9);

    let consec = 0;
    for (let i = 1; i < s.length; i += 1) {
        if (s[i] === s[i - 1] + 1) consec += 1;
    }

    const bdays = s.filter((n) => n <= 31).length;
    const doubleCal = s.filter((n) => n <= 12).length;

    let repeats = 0;
    let addlPromoted = false;
    let neighborHits = 0;

    if (prevDraw) {
        const prevSet = new Set(prevDraw.numbers);
        repeats = s.filter((n) => prevSet.has(n)).length;
        if (prevDraw.additional != null && s.includes(prevDraw.additional)) {
            addlPromoted = true;
        }

        const neighborSet = new Set<number>();
        for (const n of prevDraw.numbers) {
            if (n > 1) neighborSet.add(n - 1);
            if (n < 49) neighborSet.add(n + 1);
        }
        for (const n of prevDraw.numbers) neighborSet.delete(n);
        neighborHits = s.filter((n) => neighborSet.has(n)).length;
    }

    const g1w = draw.prizes?.g1?.winners ?? 0;
    const isRollover = g1w === 0;
    const isSoloG1 = g1w === 1;
    const isSplitG1 = g1w > 1;

    const g3 = draw.prizes?.g3?.share ?? null;
    const g3DeltaVsEra = g3 !== null ? Math.round(g3 - eraMeanG3) : null;

    const g7Winners = draw.prizes?.g7?.winners ?? null;
    const impliedTicketsSold = g7Winners !== null ? Math.round(g7Winners * 54.6) : null;

    return {
        sum,
        oddCount: odd,
        highCount: high,
        span,
        acValue: ac,
        distinctTails: tails,
        digitalRoot,
        consecutivePairs: consec,
        birthdayCount: bdays,
        doubleCalendarCount: doubleCal,
        repeatsFromPrev: repeats,
        additionalPromoted: addlPromoted,
        neighborHits,
        g3Share: g3,
        g3DeltaVsEra,
        impliedTicketsSold,
        isRollover,
        isSoloG1,
        isSplitG1,
    };
}
