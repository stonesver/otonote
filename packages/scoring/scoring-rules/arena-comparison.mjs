import { compareGekisouSection } from './gekisou-ranking.mjs';
import { createGekisouRankBonuses } from './gekisou-rules.mjs';

export function arenaRankingSample(rules, sample, missions, participantCount, sectionCache) {
  return createArenaRankingSampler(rules, missions, participantCount)(sample, sectionCache);
}

export function createArenaRankingSampler(rules, missions, participantCount) {
  const bonuses = createGekisouRankBonuses(rules, missions, participantCount);
  return (sample, sectionCache) => ({ noteScore: sample.noteScore, sections: sample.sections.map((section, j) => {
    // Different skill orders frequently produce the same section result.
    // Share the read-only tuple and its bonuses, never the sample position.
    const cache = sectionCache?.[j], prior = cache?.get(section.noteScore);
    if (prior && prior.combo === section.combo && prior.perfectCount === section.perfectCount &&
        prior.just === section.just && prior.luckPoints === section.luckPoints) return prior;
    const ranked = { ...section, bonuses: bonuses(section.index, section.noteScore) };
    cache?.set(section.noteScore, ranked);
    return ranked;
  }) });
}

/** Pairwise envelope over shared opponents. Higher task/score/perfect tuples
 * cannot rank below weaker tuples; identical tuples must share rank. We allow
 * all other rank pairs, including unproven opponent realizations. This is an
 * upper bound on regret, not a distribution or an exact feasible-match model. */
export function sectionRegret(candidate, alternative) {
  const comparison = compareGekisouSection(candidate, alternative, candidate.missionType);
  let loss = -Infinity, ranks;
  for (let a = 0; a < candidate.bonuses.length; a++) for (let b = 0; b < alternative.bonuses.length; b++) {
    if (comparison === 0 ? a !== b : comparison < 0 ? a > b : a < b) continue;
    const next = alternative.bonuses[b] - candidate.bonuses[a];
    if (next > loss) { loss = next; ranks = [a + 1, b + 1]; }
  }
  return { loss, ranks };
}

// Bound the loss against a fixed rival before comparing individual orders.
// Initially allow the rival its highest bonus and us our lowest. If we
// cannot place below it, rival rank r forces our rank into the prefix 0..r.
// Both margins below are minima over the orders, including nonmonotone tables.
function songBounds(samples) {
  const sections = samples[0].sections.map(section => ({
    weakest: section, strongest: section,
    cost: section.bonuses.map(() => Infinity), discount: section.bonuses.map(() => Infinity)
  }));
  let low = 0, high = 0, ordered = true;
  for (const sample of samples) {
    low += sample.noteScore;
    high += sample.noteScore;
    for (let j = 0; j < sections.length; j++) {
      const b = sections[j], current = sample.sections[j], bonuses = current.bonuses;
      if (compareGekisouSection(current, b.weakest, current.missionType) > 0) b.weakest = current;
      if (compareGekisouSection(current, b.strongest, current.missionType) < 0) b.strongest = current;
      let min = Infinity, max = -Infinity;
      for (let r = 0; r < bonuses.length; r++) {
        if (r && bonuses[r] > bonuses[r - 1]) ordered = false;
        min = Math.min(min, bonuses[r]);
        max = Math.max(max, bonuses[r]);
      }
      low += min;
      high += max;
      let prefix = Infinity;
      for (let r = 0; r < bonuses.length; r++) {
        prefix = Math.min(prefix, bonuses[r]);
        b.cost[r] = Math.min(b.cost[r], prefix - min);
        b.discount[r] = Math.min(b.discount[r], max - bonuses[r]);
      }
    }
  }
  return { low, high, sections, samples, ordered };
}

// All tuples passed through the mission comparison while building bounds.
function compareOrders(a, b) {
  return a.missionType === 3
    ? b.just - a.just || b.noteScore - a.noteScore || b.perfectCount - a.perfectCount
    : compareGekisouSection(a, b, a.missionType);
}

function upperLoss(left, right, songs, weight) {
  let bound = 0;
  for (let s = 0; s < left.length; s++) {
    const a = left[s], b = right[s];
    if (!Number.isSafeInteger(a.high) || !Number.isSafeInteger(b.high)) return Infinity;
    let gap = 0;
    for (let j = 0; j < a.sections.length; j++) {
      const x = a.sections[j], y = b.sections[j];
      if (compareOrders(x.weakest, y.strongest) <= 0) {
        let least = Infinity;
        for (let r = 0; r < x.cost.length; r++) least = Math.min(least, x.cost[r] + y.discount[r]);
        gap += least;
      }
    }
    bound += (b.high - a.low - gap * a.samples.length) / a.samples.length * songs[s].weight / weight;
  }
  return bound;
}

// For each alternative rank, take the minimum legal bonus at our rank.
// Tied tuples use the diagonal. Keep the original accumulation order.
function exactLoss(left, right, songs, weight) {
  let loss = 0;
  const witness = [];
  for (let s = 0; s < left.length; s++) {
    const a = left[s].samples, b = right[s].samples;
    const ordered = left[s].ordered && right[s].ordered;
    let subtotal = 0, peak = -Infinity, sampleIndex = 0;
    for (let i = 0; i < a.length; i++) {
      let bonus = 0;
      for (let j = 0; j < a[i].sections.length; j++) {
        const x = a[i].sections[j], y = b[i].sections[j];
        const cmp = compareOrders(x, y);
        // With nonincreasing awards a weaker tuple can take last against
        // first. Otherwise our minimum in a prefix is its final element.
        if (ordered && cmp > 0) {
          bonus += y.bonuses[0] - x.bonuses[x.bonuses.length - 1];
          continue;
        }
        let best = -Infinity, min = Infinity;
        for (let k = 0; k < x.bonuses.length; k++) {
          const r = cmp > 0 ? x.bonuses.length - 1 - k : k;
          min = !ordered && cmp ? Math.min(min, x.bonuses[r]) : x.bonuses[r];
          best = Math.max(best, y.bonuses[r] - min);
        }
        bonus += best;
      }
      const delta = b[i].noteScore - a[i].noteScore + bonus;
      subtotal += delta;
      if (delta > peak) { peak = delta; sampleIndex = i; }
    }
    const meanLoss = subtotal / a.length;
    loss += meanLoss * songs[s].weight / weight;
    witness.push({ songIndex: s, meanLoss, worstSample: { sampleIndex, delta: peak } });
  }
  return { loss, witness };
}

/** Each candidate has rows in the same song/sample/order sequence. Opponents
 * can vary across those rows. Maximize over ONE alternative after aggregating
 * the entire pool, never splice per-song winners into an unattainable team. */
export function rankArenaCandidates(candidates, songs) {
  return extendArenaRanking([], candidates, songs);
}

// For unchanged songs and samples, each incumbent already has its maximum
// over all other incumbents. Only pairs involving a new team can change it.
export function extendArenaRanking(previous, additions, songs, cache = new WeakMap()) {
  const candidates = previous.concat(additions);
  if (!candidates.length) throw Error('没有完整可计算的候选队伍');
  const totalWeight = songs.reduce((sum, song) => sum + song.weight, 0);
  const aggregate = (candidate, fn) => candidate.songs.reduce((sum, row, s) =>
    sum + songs[s].weight / totalWeight * row.samples.reduce((n, sample) => n + fn(sample), 0) / row.samples.length, 0);
  const bounds = candidates.map(c => {
    let rows = cache.get(c.songs);
    if (!rows) {
      rows = c.songs.map(row => songBounds(row.samples));
      cache.set(c.songs, rows);
    }
    return rows;
  });
  const upper = new Float64Array(candidates.length);
  const result = candidates.map((candidate, x) => {
    const incumbent = x < previous.length;
    let worstLoss = incumbent ? candidate.worstLoss : 0, alternative = candidate, witness = [];
    const start = incumbent ? previous.length : 0;
    let first = -1;
    for (let y = start; y < candidates.length; y++) {
      if (x === y) continue;
      upper[y] = upperLoss(bounds[x], bounds[y], songs, totalWeight);
      if (upper[y] > worstLoss && (first < 0 || upper[y] > upper[first])) first = y;
    }
    if (first >= 0) {
      // Establish a floor with the largest bound, but resolve exact ties
      // in the original candidate order (including previous rounds).
      const floor = exactLoss(bounds[x], bounds[first], songs, totalWeight);
      for (let y = start; y < candidates.length; y++) {
        if (x === y || upper[y] <= worstLoss || upper[y] < floor.loss) continue;
        const pair = y === first ? floor : exactLoss(bounds[x], bounds[y], songs, totalWeight);
        if (pair.loss > worstLoss) {
          worstLoss = pair.loss;
          witness = pair.witness;
          alternative = candidates[y];
        }
      }
    }
    if (incumbent && alternative === candidate) return candidate;
    // Only the first worst sample needs its first maximizing rank pair.
    for (const { songIndex, worstSample } of witness) {
      const left = candidate.songs[songIndex].samples[worstSample.sampleIndex];
      const right = alternative.songs[songIndex].samples[worstSample.sampleIndex];
      worstSample.ranks = left.sections.map((section, j) => sectionRegret(section, right.sections[j]).ranks);
    }
    return { ...candidate, worstLoss, alternativeId: alternative.id, witness,
      sameRankScore: incumbent ? candidate.sameRankScore : aggregate(candidate, sample => sample.noteScore + sample.sections.reduce((sum, section) => sum + section.bonuses.at(-1), 0)),
      firstRankScore: incumbent ? candidate.firstRankScore : aggregate(candidate, sample => sample.noteScore + sample.sections.reduce((sum, section) => sum + section.bonuses[0], 0)),
      noteScore: incumbent ? candidate.noteScore : aggregate(candidate, sample => sample.noteScore)
    };
  });
  return result.sort((a, b) => a.worstLoss - b.worstLoss || b.sameRankScore - a.sameRankScore || a.id.localeCompare(b.id));
}
