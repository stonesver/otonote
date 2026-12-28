import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compileTestEffect } from './fixtures/gekisou-skill-fixture.mjs';
import { compileGekisouEffects } from '../../packages/scoring/scoring-rules/gekisou-skill-runtime.mjs';
import { prepareGekisouFixedInput, prepareGekisouReplay, replayGekisouFrames } from '../../packages/scoring/scoring-rules/gekisou-frame-replay.mjs';
import { replayScoreTimeline } from '../../packages/scoring/scoring-rules/formal-score-replay.mjs';

const rules = JSON.parse(readFileSync(new URL('../../packages/scoring/data/formal-scoring-rules.json', import.meta.url)));
// Keep RUSH active through the boundary so no later draw can cancel it.
rules.tables.LiveGekisouLuckBonusLot = rules.tables.LiveGekisouLuckBonusLot.filter(row => row._lotResult === 3);

function activeSupport(cardId) {
  const effects = compileGekisouEffects(rules, { slots: [
    { memberCardId: 'member-card-1', supportCardId: `support-card-${cardId}` },
  ] });
  return effects.find(e => e.kind === 'support' && e.active);
}

function replaySupport(cardId, endMs, frameRate) {
  const effect = activeSupport(cardId);
  const rush = effect.missionType === 2;
  const ranges = [{ index: 1, startMs: 1000, endMs, missionType: effect.missionType }];
  const times = Array.from({ length: rush ? 20 : 10 }, (_, i) => 1000 + i * 40);
  times.push(endMs, endMs + 1, endMs + 3, endMs + 165);
  const events = times.map((timeMs, scoreIndex) => ({ timeMs, scoreIndex, type: 1 }));
  const timeline = { events, skillTimes: [] }, scenario = { ranks: [1], frameRate, timingOffsetMs: 0 };
  const prepared = prepareGekisouReplay(rules, timeline, ranges, scenario);
  const run = options => replayGekisouFrames(rules, timeline, ranges, [effect], scenario, 1, { prepared, ...options });
  const dense = run();
  assert.deepEqual(run({ eventDriven: true }).commands, dense.commands);
  if (rush) {
    const fixedInput = prepareGekisouFixedInput(prepared, events.map(() => 5), rules.tables.LiveComboScoreBonus);
    assert.deepEqual(run({ eventDriven: true, fixedInput }).commands, dense.commands);
  }
  const commands = dense.commands.filter(c => c.source === effect.key)
    .map(({ timeMs, ownerId, arrivalFrame, value }) => ({ timeMs, ownerId, arrivalFrame, general: value }));
  const { notes } = replayScoreTimeline({ events, commands, frameRate,
    scoreNote: (_note, state) => ({ score: Math.round(state.general * 10000) }) });
  return { removal: commands.at(-1), factors: notes.slice(-4).map(note => note.result.score) };
}

test('COMBO and JUST support release at end + 1 ms even for notes arriving in the same frame', () => {
  for (const frameRate of [30, 60, 120]) {
    for (const [cardId, bonus] of [[5, 50], [3, 300]]) {
      const { removal, factors } = replaySupport(cardId, 2013, frameRate);
      assert.equal(removal.arrivalFrame, Math.ceil(2013 * frameRate / 1000));
      assert.equal(removal.timeMs, 2014);
      assert.deepEqual(factors, [10000 + bonus, 10000, 10000, 10000]);
    }
  }
});

test('RUSH support stops on the frame that processes the end, independently of the lottery bonus', () => {
  const { removal, factors } = replaySupport(1, 2013, 60);
  assert.equal(removal.arrivalFrame, 121);
  assert.equal(removal.timeMs, 2016);
  assert.deepEqual(factors, [12000, 12000, 10000, 10000]);
  const aligned = replaySupport(1, 2000, 60);
  assert.equal(aligned.removal.timeMs, 2000);
  assert.deepEqual(aligned.factors, [10000, 10000, 10000, 10000]);
});

test('7013 overrides a simultaneous expiry and triggers at state 5, then resets the execution budget at state 7', () => {
  const completion = [[{ type: 7013 }]];
  const timed = compileTestEffect(rules, { type: 2000, missionType: 1, key: 'timed', release: completion,
    definition: { _activationTimeSecond: 1.005 } });
  const once = compileTestEffect(rules, { type: 2000, missionType: 1, key: 'once', trigger: completion, reset: completion,
    definition: { _activationTimeSecond: .1, _effectExecuteLimitCount: 1 } });
  const { commands, states } = replayGekisouFrames(rules, { events: [], skillTimes: [] },
    [{ index: 1, startMs: 1000, endMs: 2013, missionType: 1 }], [timed, once],
    { ranks: [1], frameRate: 60, timingOffsetMs: 0 }, 1, { eventDriven: true });
  assert.deepEqual(commands.filter(c => c.arrivalFrame === 121).map(c => [c.source, c.timeMs, c.value]),
    [['timed', 2014, -1], ['once', 2014, 1]]);
  assert.equal(states[0].effects[1].uses, 0);
});

test('a late PERFECT counts in the section but cannot activate a 7020 interval after play ends', () => {
  const effect = activeSupport(27);
  const times = [...Array.from({ length: 54 }, (_, i) => 1000 + i * 15), 1930];
  function play(delay) {
    const events = times.map((timeMs, scoreIndex) => ({ timeMs, scoreIndex, type: 1, originalJudgement: 5,
      inputFrame: Math.ceil((timeMs + (scoreIndex === 54 ? delay : 0)) * 60 / 1000) }));
    const { states } = replayGekisouFrames(rules, { events, skillTimes: [] },
      [{ index: 1, startMs: 1000, endMs: 2013, missionType: 3 }], [effect],
      { ranks: [1], frameRate: 60, timingOffsetMs: 0 }, 1, { performanceInput: { judgements: events } });
    assert.equal(states[0].perfectCount, 55);
    return states[0].effects[0].uses;
  }
  assert.equal(play(0), 1);
  assert.equal(play(100), 0);
});
