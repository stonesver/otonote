import { rankGekisouSection } from '../../../packages/scoring/scoring-rules/gekisou-ranking.mjs';
import { createScoringRandom } from '../../../packages/scoring/scoring-rules/gekisou-luck.mjs';
import { skillOrdersFor } from '../../../packages/scoring/scoring-rules/skill-order-sampling.mjs';

const full = skillOrdersFor('full').map(order => order.join());
const screen = skillOrdersFor('screen').map(order => full.indexOf(order.join()));

// Keep each opponent's three sections together. Within each operation sample
// every player uses all 120 orders, without forcing everyone to fire in sync.
export function comboReference(teams, songs, count, seed) {
  if (!teams.length) throw Error('没有可完整计算的 COMBO 计数参考队伍');
  const ranked = teams.map(team => {
    let combo = 0, score = 0;
    team.songs.forEach(({ samples }, s) => {
      for (const sample of samples) for (const section of sample.sections) {
        combo += songs[s].weight * section.combo;
        score += songs[s].weight * section.noteScore;
      }
    });
    return { team, combo, score };
  }).sort((a, b) => b.combo - a.combo || b.score - a.score || a.team.id.localeCompare(b.team.id));
  const opponents = Array.from({ length: count }, (_, i) => ranked[i % ranked.length].team);
  const random = createScoringRandom(seed);
  const rooms = songs.map((_, s) => {
    const samples = opponents.map(team => {
      const rows = team.songs[s].samples.slice();
      for (let start = 0; start < rows.length; start += full.length) {
        for (let i = full.length - 1; i > 0; i--) {
          const j = Math.floor(random() * (i + 1));
          [rows[start + i], rows[start + j]] = [rows[start + j], rows[start + i]];
        }
      }
      return rows;
    });
    return samples[0].map((sample, i) => sample.sections.map((_, j) =>
      samples.map(rows => rows[i].sections[j])));
  });
  return { teams: opponents.map(({ id, draft }) => ({ id, slots: draft.slots })), rooms };
}

export function comboScreenOrders(rows) {
  return Array.from({ length: rows.length / full.length }, (_, k) =>
    screen.map(i => rows[k * full.length + i])).flat();
}

// Compare existing seeds and new single changes on the same orders when
// choosing complementary pairs. Only the initial seeds need projecting.
export function screenComboSeeds(teams, songs, rooms) {
  const rows = teams.map(({ id, draft, songs }) => ({ id, draft, songs: songs.map(({ samples }) => ({
    samples: comboScreenOrders(samples)
  })) }));
  return scoreComboTeams(rows, songs, rooms, true);
}

// Screening can settle a song before the worker releases its samples.
export function scoreComboSong(samples, rooms) {
  const sections = [0, 1, 2].map(() => ({ combo: 0, peak: 0, minRank: Infinity, maxRank: 0, firsts: 0 }));
  let sum = 0, high = 0, low = 0, base = 0;
  const n = samples.length;
  for (let i = 0; i < n; i++) {
    const sample = samples[i];
    base += sample.noteScore;
    for (let j = 0; j < sections.length; j++) {
      const section = sample.sections[j], stats = sections[j];
      const rank = rankGekisouSection(section, rooms[i][j], 1);
      sum += section.bonuses[rank - 1];
      high += section.bonuses[0];
      low += section.bonuses.at(-1);
      stats.combo += section.combo;
      stats.peak = Math.max(stats.peak, section.combo);
      stats.minRank = Math.min(stats.minRank, rank);
      stats.maxRank = Math.max(stats.maxRank, rank);
      if (rank === 1) stats.firsts++;
    }
  }
  for (const stats of sections) stats.combo /= n;
  return { contest: { score: (base + sum) / n, sections }, base, high, low, n };
}

export function scoreComboTeams(candidates, songs, rooms, screening = false) {
  const opponents = screening ? rooms.map(comboScreenOrders) : rooms;
  const total = songs.reduce((n, song) => n + song.weight, 0);
  for (const candidate of candidates) {
    let score = 0, first = 0, last = 0, notes = 0, counts = 0;
    candidate.songs.forEach((row, s) => {
      const { contest, base, high, low, n } = row.screening ?? scoreComboSong(row.samples, opponents[s]);
      const weight = songs[s].weight / total;
      for (const stats of contest.sections) counts += stats.combo * weight;
      row.contest = contest;
      score += weight * row.contest.score;
      first += weight * (base + high) / n;
      last += weight * (base + low) / n;
      notes += weight * base / n;
    });
    Object.assign(candidate, { comboScore: score, comboCount: counts, noteScore: notes, firstRankScore: first, sameRankScore: last });
  }
  return candidates.sort(compareComboTeams);
}

export function compareComboTeams(a, b) {
  return b.comboScore - a.comboScore || b.firstRankScore - a.firstRankScore || a.id.localeCompare(b.id);
}

export function summarizeComboPool(ranked, songs, rooms) {
  for (const team of ranked) team.worstLoss = ranked[0].comboScore - team.comboScore;
  songs.forEach((song, s) => {
    song.opponentPeaks = [0, 1, 2].map(j => rooms[s].reduce((peak, row) =>
      Math.max(peak, ...row[j].map(section => section.combo)), 0));
    song.comboPeaks = [0, 1, 2].map(j => ranked.reduce((best, team) =>
      Math.max(best, team.songs[s].contest.sections[j].peak), 0));
  });
}
