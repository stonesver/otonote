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

// Slots with identical factor commands differ only in owner ordering on
// timestamp ties. Keep all owners on a tie with a task or another position.
function equivalentSlots(table, task, strength = true) {
  const owners = new Map(task.map(c => [c.timeMs, -1]));
  for (const [i, row] of table.entries()) for (const slot of row) for (const c of slot) {
    const first = owners.get(c.timeMs);
    owners.set(c.timeMs, first == null || first === i ? i : -1);
  }
  return table.map((row, i) => row.map(slot => row.findIndex(other =>
    slot.length === other.length && slot.every((c, j) => {
      const d = other[j];
      return c.timeMs === d.timeMs && c.arrivalFrame === d.arrivalFrame && c.phase === d.phase &&
        (owners.get(c.timeMs) === i ? c.ownerId % 100 === d.ownerId % 100 : c.ownerId === d.ownerId) &&
        (!strength || c.general === d.general && c.just === d.just && c.perfect === d.perfect &&
          c.great === d.great && c.good === d.good);
    }))));
}

function addScoreFactors(state, c, sign) {
  if (c.general) state.general = Math.fround(state.general + sign * c.general);
  if (c.just) state.just = Math.fround(state.just + sign * c.just);
  if (c.perfect) state.perfect = Math.fround(state.perfect + sign * c.perfect);
  if (c.great) state.great = Math.fround(state.great + sign * c.great);
  if (c.good) state.good = Math.fround(state.good + sign * c.good);
}

// When only the strengths of ordinary skills change, native replay visits
// the same buckets and performs the same undo operations. Record the first
// pass, then vary its ordinary commands and exact incoming f32 residues.
function createFactorProgram(p, clock, table, beforeInputs, scoreNote, award, shapes) {
  if (!p.notes.compact || p.frames.some(([, notes]) => notes.some(n => !n.groupNotes))) return null;
  const programs = [], ordinary = [];
  return (order, input) => {
    let key = 0;
    ordinary.length = 0;
    for (const i of p.positions) {
      key = key * table[i].length + shapes[i][order[i]];
      ordinary.push(...table[i][order[i]]);
    }
    const program = programs[key];
    if (!program) {
      const slots = new Map(ordinary.map((c, slot) => [c, { slot }]));
      const ops = [], changes = new Map(), last = new Map();
      // JUST task effects only alter general score. A bucket containing
      // ordinary commands must recompute its whole f32 undo diff, including
      // the general prefix before its first ordinary command.
      p.notes.compact.operations = {
        apply(c, delta) {
          const op = slots.get(c) ?? c.general;
          if (typeof op !== 'number' && !changes.has(delta)) changes.set(delta, [delta.general]);
          changes.get(delta)?.push(op);
          ops.push(op);
        },
        undo(delta) {
          const undo = changes.get(delta);
          ops.push(undo ? { undo } : -delta.general);
          changes.delete(delta);
        }
      };
      const result = replayScoreTimeline({ commands: ordinary.concat(p.task), clock, beforeInputs, initialFactors: input,
        scoreNote(note, factor) {
          const op = { note, section: null, final: false };
          last.set(note, op);
          ops.push(op);
          return scoreNote(note, factor);
        },
        preparedNotes: p.notes, retainNotes: false, frameActions: gekisouSettlementActions(p.states, s => {
          const lo = scoreFrame(s.startMs), hi = scoreFrame(s.endMs);
          for (const [note, op] of last) {
            const bucket = scoreFrame(note.timeMs);
            if (bucket > lo && bucket <= hi) op.section = s;
          }
          return award(s);
        }) });
      p.notes.compact.operations = null;
      // Only the final execution at each historical query and at the end
      // contributes. Intermediate note scores never affect factor state.
      for (const op of last.values()) op.final = true;
      programs[key] = ops.filter(op => typeof op === 'number' || !op.note || op.section || op.final);
      return result;
    }
    const state = input ? { ...input } : { general: 1, just: 0, perfect: 0, great: 0, good: 0, luck: 0 };
    let score = 0;
    for (const s of p.states) s.noteScore = 0;
    for (const op of program) {
      if (typeof op === 'number') state.general = Math.fround(state.general + op);
      else if (op.slot != null) addScoreFactors(state, ordinary[op.slot], 1);
      else if (op.undo) {
        const delta = { general: 0, just: 0, perfect: 0, great: 0, good: 0 };
        for (const c of op.undo) {
          if (typeof c === 'number') delta.general = Math.fround(delta.general + c);
          else addScoreFactors(delta, ordinary[c.slot], 1);
        }
        addScoreFactors(state, delta, -1);
      } else {
        const value = scoreNote(op.note, state);
        if (op.section) op.section.noteScore += value;
        if (op.final) score += value;
      }
    }
    for (const s of p.states) score += (s.rankingBonus = award(s));
    return { score, state };
  };
}

// Every permutation still uses its own exact incoming Float32 residues.
// Score deltas are integers. Earlier fixed awards cancel in both endpoint
// queries and are excluded from the raw song score.
export function createSegmentReplay({ replay, scoreNotes, table, taskCommands }, award, beforeInputs, scoreNote) {
  const { clock, states } = replay;
  if (states.at(-1).endMs > scoreNotes.musicLengthMs) return null;
  const parts = splitOrders(replay, scoreNotes, table, taskCommands);
  if (!parts) return null;
  const just = states.every(s => s.missionType === 3);
  const slots = just && equivalentSlots(table, taskCommands);
  const shapes = just && taskCommands.every(c => c.general !== undefined) && equivalentSlots(table, taskCommands, false);
  for (const p of parts) {
    p.notes = { ...scoreNotes, frames: p.frames };
    p.program = shapes && createFactorProgram(p, clock, table, beforeInputs, scoreNote, award, shapes);
    if (!p.program) p.actions = gekisouSettlementActions(p.states, award);
  }
  return order => {
    const sections = [];
    let input = null, noteScore = 0;
    for (const p of parts) {
      let key = 0;
      for (const position of p.positions) {
        const slot = order[position];
        key = key * table[0].length + (slots ? slots[position][slot] : slot);
      }
      let item = p.cache[key];
      while (item && item.input !== input &&
        (item.input.general !== input.general || item.input.perfect !== input.perfect || item.input.just !== input.just ||
        item.input.great !== input.great || item.input.good !== input.good)) item = item.next;
      if (!item) {
        let result;
        if (p.program) result = p.program(order, input);
        else {
          const commands = [];
          for (const position of p.positions) commands.push(...table[position][order[position]]);
          commands.push(...p.task);
          result = replayScoreTimeline({ commands, clock, beforeInputs, scoreNote, initialFactors: input,
            preparedNotes: p.notes, retainNotes: false, frameActions: p.actions });
        }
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
