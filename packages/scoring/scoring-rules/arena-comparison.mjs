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

// Orders share immutable section tuples. Remember just the most recent
// opponent for each left tuple, scoped to one candidate and one song.
function comparisonRows(samples) {
  const entries = new Map();
  function entry(section) {
    let cached = entries.get(section);
    if (!cached) {
      cached = { section, other: null, forward: 0, reverse: 0 };
      entries.set(section, cached);
    }
    return cached;
  }
  return samples.map(({ noteScore, sections }) => ({ noteScore, sections: sections.map(entry) }));
}

// For a stronger A the allowed rank pairs are a <= b. At each b, the
// smallest and largest A bonuses seen so far give the two directed worst
// losses. Ties use only the diagonal. No monotonic reward assumption.
function comparePair(cached, v) {
  const u = cached.section;
  const cmp = compareGekisouSection(u, v, u.missionType);
  const better = cmp <= 0 ? u.bonuses : v.bonuses;
  const worse = cmp <= 0 ? v.bonuses : u.bonuses;
  let low = Infinity, high = -Infinity, loss = -Infinity, gain = -Infinity;
  for (let r = 0; r < better.length; r++) {
    low = cmp ? Math.min(low, better[r]) : better[r];
    high = cmp ? Math.max(high, better[r]) : better[r];
    loss = Math.max(loss, worse[r] - low);
    gain = Math.max(gain, high - worse[r]);
  }
  cached.other = v;
  cached.forward = cmp <= 0 ? loss : gain;
  cached.reverse = cmp <= 0 ? gain : loss;
}

function accumulatePair(left, right, losses, x, y, weight, totalWeight) {
  let forward = 0, reverse = 0;
  for (let i = 0; i < left.length; i++) {
    const a = left[i], b = right[i];
    let ab = 0, ba = 0;
    for (let j = 0; j < a.sections.length; j++) {
      const cached = a.sections[j], other = b.sections[j];
      if (cached.other !== other) comparePair(cached, other);
      ab += cached.forward;
      ba += cached.reverse;
    }
    forward += b.noteScore - a.noteScore + ab;
    reverse += a.noteScore - b.noteScore + ba;
  }
  losses[x][y] += forward / left.length * weight / totalWeight;
  losses[y][x] += reverse / left.length * weight / totalWeight;
}

// Materialize the original first-maximizing rank pair only for the selected
// opponent. This also preserves the earliest sample on an equal loss.
function lossWitness(candidate, alternative) {
  return candidate.songs.map((row, s) => {
    let subtotal = 0, worstSample = null;
    for (let i = 0; i < row.samples.length; i++) {
      const a = row.samples[i], b = alternative.songs[s].samples[i];
      const sections = a.sections.map((section, j) => sectionRegret(section, b.sections[j]));
      const delta = b.noteScore - a.noteScore + sections.reduce((n, section) => n + section.loss, 0);
      subtotal += delta;
      if (!worstSample || delta > worstSample.delta) worstSample = { sampleIndex: i, delta, ranks: sections.map(section => section.ranks) };
    }
    return { songIndex: s, meanLoss: subtotal / row.samples.length, worstSample };
  });
}

/** Each candidate has rows in the same song/sample/order sequence. Opponents
 * can vary across those rows. Maximize over ONE alternative after aggregating
 * the entire pool, never splice per-song winners into an unattainable team. */
export function rankArenaCandidates(candidates, songs) {
  return extendArenaRanking([], candidates, songs);
}

// For unchanged songs and samples, each incumbent already has its maximum
// over all other incumbents. Only pairs involving a new team can change it.
export function extendArenaRanking(previous, additions, songs) {
  const candidates = previous.concat(additions);
  if (!candidates.length) throw Error('没有完整可计算的候选队伍');
  const totalWeight = songs.reduce((sum, song) => sum + song.weight, 0);
  const aggregate = (candidate, fn) => candidate.songs.reduce((sum, row, s) =>
    sum + songs[s].weight / totalWeight * row.samples.reduce((n, sample) => n + fn(sample), 0) / row.samples.length, 0);
  const losses = candidates.map(() => new Float64Array(candidates.length));
  for (const [s, song] of songs.entries()) {
    const rows = candidates.map(c => c.songs[s].samples);
    for (let x = 0; x + 1 < rows.length; x++) {
      const left = comparisonRows(rows[x]);
      for (let y = Math.max(x + 1, previous.length); y < rows.length; y++) {
        accumulatePair(left, rows[y], losses, x, y, song.weight, totalWeight);
      }
    }
  }
  const result = candidates.map((candidate, x) => {
    const incumbent = x < previous.length;
    let worstLoss = incumbent ? candidate.worstLoss : 0, alternative = candidate;
    for (let y = 0; y < candidates.length; y++) {
      if (losses[x][y] > worstLoss) { worstLoss = losses[x][y]; alternative = candidates[y]; }
    }
    if (incumbent && alternative === candidate) return candidate;
    return { ...candidate, worstLoss, alternativeId: alternative.id,
      witness: alternative === candidate ? [] : lossWitness(candidate, alternative),
      sameRankScore: aggregate(candidate, sample => sample.noteScore + sample.sections.reduce((sum, section) => sum + section.bonuses.at(-1), 0)),
      firstRankScore: aggregate(candidate, sample => sample.noteScore + sample.sections.reduce((sum, section) => sum + section.bonuses[0], 0)),
      noteScore: aggregate(candidate, sample => sample.noteScore)
    };
  });
  return result.sort((a, b) => a.worstLoss - b.worstLoss || b.sameRankScore - a.sameRankScore || a.id.localeCompare(b.id));
}
