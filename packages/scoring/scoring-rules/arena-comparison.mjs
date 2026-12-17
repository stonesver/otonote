import { compareGekisouSection } from './gekisou-ranking.mjs';
import { gekisouRankingBonus } from './gekisou-rules.mjs';

export function arenaRankingSample(rules, sample, missions, participantCount) {
  return { noteScore: sample.noteScore, sections: sample.sections.map(section => ({ ...section,
    bonuses: Array.from({ length: participantCount }, (_, i) => gekisouRankingBonus(rules, {
      missions, sectionIndex: section.index, rank: i + 1, sectionScore: section.noteScore
    }).additionalScore)
  })) };
}

/** Pairwise envelope over shared opponents. Higher task/score/perfect tuples
 * cannot rank below weaker tuples; identical tuples must share rank. We allow
 * all other rank pairs, including unproven opponent realizations. This is an
 * upper bound on regret, not a distribution or an exact feasible-match model. */
function sectionLoss(candidate, alternative, ranks) {
  const comparison = compareGekisouSection(candidate, alternative, candidate.missionType);
  let loss = -Infinity;
  for (let a = 0; a < candidate.bonuses.length; a++) {
    const start = comparison > 0 ? 0 : a;
    const end = comparison < 0 ? alternative.bonuses.length : a + 1;
    for (let b = start; b < end; b++) {
      const next = alternative.bonuses[b] - candidate.bonuses[a];
      if (next > loss) {
        loss = next;
        if (ranks) { ranks[0] = a + 1; ranks[1] = b + 1; }
      }
    }
  }
  return loss;
}

export function sectionRegret(candidate, alternative) {
  const ranks = [];
  return { loss: sectionLoss(candidate, alternative, ranks), ranks };
}

// Materialize the per-song witness only for the worst alternative. Screening
// hundreds of replacements otherwise allocates ranks for every pair/sample.
function songLoss(row, other, witness) {
  let subtotal = 0;
  for (let i = 0; i < row.samples.length; i++) {
    const a = row.samples[i], b = other.samples[i];
    let delta = b.noteScore - a.noteScore;
    for (let j = 0; j < a.sections.length; j++) delta += sectionLoss(a.sections[j], b.sections[j]);
    subtotal += delta;
    if (witness && (!witness.worstSample || delta > witness.worstSample.delta)) {
      witness.worstSample = { sampleIndex: i, delta, ranks: a.sections.map((section, j) => sectionRegret(section, b.sections[j]).ranks) };
    }
  }
  return subtotal / row.samples.length;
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
  const result = candidates.map((candidate, index) => {
    const incumbent = index < previous.length;
    let worstLoss = incumbent ? candidate.worstLoss : 0, worst = candidate;
    for (const alternative of incumbent ? additions : candidates) {
      if (alternative.id === candidate.id) continue;
      let loss = 0;
      for (let s = 0; s < songs.length; s++) {
        loss += songLoss(candidate.songs[s], alternative.songs[s]) * songs[s].weight / totalWeight;
      }
      if (loss > worstLoss) { worstLoss = loss; worst = alternative; }
    }
    if (incumbent && worst === candidate) return candidate;
    const witness = worst === candidate ? [] : candidate.songs.map((row, songIndex) => {
      const detail = { songIndex };
      detail.meanLoss = songLoss(row, worst.songs[songIndex], detail);
      return detail;
    });
    return { ...candidate, worstLoss, alternativeId: worst.id, witness,
      sameRankScore: aggregate(candidate, sample => sample.noteScore + sample.sections.reduce((sum, section) => sum + section.bonuses.at(-1), 0)),
      firstRankScore: aggregate(candidate, sample => sample.noteScore + sample.sections.reduce((sum, section) => sum + section.bonuses[0], 0)),
      noteScore: aggregate(candidate, sample => sample.noteScore)
    };
  });
  return result.sort((a, b) => a.worstLoss - b.worstLoss || b.sameRankScore - a.sameRankScore || a.id.localeCompare(b.id));
}
