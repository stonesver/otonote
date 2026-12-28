import { replayScoreTimeline, scoreFrame } from './formal-score-replay.mjs';
import { gekisouSettlementActions } from './gekisou-score-settlement.mjs';

// A later arrival can rewind the score cursor to its authored 40 ms bucket.
// A settlement can rewind all the way to the section start. Join overlapping
// intervals, including all possible skill choices at each position. Between
// the resulting parts only the running factor state crosses the boundary.
function splitOrders({ clock, states }, { frames }, table, task) {
  const intervals = [];
  for (const [position, commands] of table.entries()) {
    let first = Infinity, last = -1;
    for (const slot of commands) for (const c of slot) {
      const arrival = clock.timeAt(c.arrivalFrame);
      first = Math.min(first, c.timeMs, arrival);
      last = Math.max(last, c.timeMs, arrival);
    }
    if (last >= 0) intervals.push({ first: scoreFrame(first), last: scoreFrame(last), position });
  }
  for (const [frame, notes] of frames) {
    let first = clock.timeAt(frame), last = first;
    for (const note of notes) {
      first = Math.min(first, note.timeMs);
      last = Math.max(last, note.timeMs);
    }
    intervals.push({ first: scoreFrame(first), last: scoreFrame(last) });
  }
  for (const c of task) {
    const arrival = clock.timeAt(c.arrivalFrame);
    intervals.push({ first: scoreFrame(Math.min(c.timeMs, arrival)), last: scoreFrame(Math.max(c.timeMs, arrival)) });
  }
  for (const s of states) intervals.push({ first: scoreFrame(s.startMs), last: scoreFrame(clock.timeAt(s.releaseFrame + 2)) });
  intervals.sort((a, b) => a.first - b.first);
  const parts = [];
  let start = 0, end = -1;
  for (const { first, last, position } of intervals) {
    if (first > end) start = first;
    end = Math.max(end, last);
    if (position === undefined) continue;
    if (!parts.length || parts.at(-1).start !== start) {
      parts.push({ start, positions: [], frames: [], states: [], task: [], cache: [] });
    }
    parts.at(-1).positions.push(position);
  }
  if (parts.length < 2) return null;
  function part(timeMs) {
    const bucket = scoreFrame(timeMs);
    for (let i = parts.length - 1; i > 0; i--) if (bucket >= parts[i].start) return parts[i];
    return parts[0];
  }
  for (const row of frames) part(clock.timeAt(row[0])).frames.push(row);
  for (const s of states) part(s.startMs).states.push(s);
  for (const c of task) part(c.timeMs).task.push(c);
  for (const p of parts) p.positions.sort((a, b) => a - b);
  return parts;
}

// Every permutation still uses its own exact incoming Float32 residues.
// Score deltas are integers. Earlier fixed awards cancel in both endpoint
// queries and are excluded from the raw song score.
export function createSegmentReplay({ replay, scoreNotes, table, taskCommands }, award, beforeInputs, scoreNote) {
  const { clock, states } = replay;
  if (states.at(-1).endMs > scoreNotes.musicLengthMs) return null;
  const parts = splitOrders(replay, scoreNotes, table, taskCommands);
  if (!parts) return null;
  for (const p of parts) {
    p.notes = { ...scoreNotes, frames: p.frames };
    p.actions = gekisouSettlementActions(p.states, award);
  }
  return order => {
    const sections = [];
    let input = null, noteScore = 0;
    for (const p of parts) {
      let key = 0;
      for (const position of p.positions) key = key * table[0].length + order[position];
      let item = p.cache[key];
      while (item && item.input !== input &&
        (item.input.general !== input.general || item.input.perfect !== input.perfect || item.input.just !== input.just ||
        item.input.great !== input.great || item.input.good !== input.good)) item = item.next;
      if (!item) {
        const commands = [];
        for (const position of p.positions) commands.push(...table[position][order[position]]);
        commands.push(...p.task);
        const result = replayScoreTimeline({ commands, clock, beforeInputs, scoreNote, initialFactors: input,
          preparedNotes: p.notes, retainNotes: false, frameActions: p.actions });
        let score = result.score;
        const rows = p.states.map(s => {
          score -= s.rankingBonus;
          return { index: s.index, missionType: s.missionType, noteScore: s.noteScore, just: s.just,
            combo: s.maxCombo, luckPoints: s.luck.state.bonusPoints, perfectCount: s.perfectCount };
        });
        item = p.cache[key] = { input, output: result.state, score, rows, next: p.cache[key] };
      }
      input = item.output;
      noteScore += item.score;
      sections.push(...item.rows);
    }
    return { noteScore, sections };
  };
}
