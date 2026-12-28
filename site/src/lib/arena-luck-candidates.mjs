import { arenaSlotReplacements } from './arena-team-replacements.mjs';
import { createFormationCalculator } from './scoring-rules/formation-power.mjs';
import { resolveSearchInput } from './scoring-rules/formation-input.mjs';
import { createGridPairingFactory } from './scoring-rules/maximum-pairing.mjs';
import { compilePairingModels, draftFromPairing, supportedSkillPool } from './inventory-optimizer.mjs';
import { createTeamDraft } from './team-draft.mjs';
import { stableSnapshotHash } from './scoring-engine.mjs';
import { compileGekisouEffects } from '../../../packages/scoring/scoring-rules/gekisou-skill-runtime.mjs';
import { checkTeamCompatibility } from './team-workspace-compatibility.mjs';

const roles = new Map([[11001, '涨槽'], [11002, 'RUSH 点数'], [11003, '槽量补充'], [11005, '抽奖保底'], [2000, 'RUSH 得分'], [3004, '生命保护']]);
export const luckPointEffects = new Set([11001, 11002, 11003, 11005]);

/** Additional exploration witnesses, never a substitute for replay ranking.
 * Keep power/active-skill tradeoffs instead of letting power alone discard a
 * weaker-stat card with a stronger applicable band branch. */
export function luckSkillTradeoffs(candidates, values) {
  const groups = new Map();
  for (const candidate of candidates) {
    if (!groups.has(candidate.family)) groups.set(candidate.family, []);
    groups.get(candidate.family).push({ candidate, values: [candidate.power, ...values(candidate)] });
  }
  return [...groups.values()].flatMap(group => group.filter(row => !group.some(other =>
    other.values.every((value, i) => value >= row.values[i]) && other.values.some((value, i) => value > row.values[i])
  )).map(row => row.candidate));
}

/** Retain different mechanisms before spending frame replays. Power chooses
 * seeds WITHIN a constraint; it never supplies the final recommendation. */
export function selectLuckSeeds(candidates, limit) {
  const groups = new Map();
  for (const candidate of candidates) {
    if (!groups.has(candidate.family)) groups.set(candidate.family, []);
    groups.get(candidate.family).push(candidate);
  }
  for (const group of groups.values()) group.sort((a, b) => b.power - a.power || a.id.localeCompare(b.id));
  const selected = new Map();
  for (let round = 0; selected.size < limit; round++) {
    let found = false;
    for (const group of groups.values()) if (round < group.length) {
      found = true; const candidate = group[round];
      if (!selected.has(candidate.id)) selected.set(candidate.id, candidate);
      if (selected.size === limit) break;
    }
    if (!found) break;
  }
  return [...selected.values()];
}

// Neighbours share account growth and song bonuses. Sum native integer pair
// contributions and evaluate the leader against the actual five members.
function createLuckTeamPower(power, draft) {
  const weights = power.eventPairWeights(draft), members = new Map();
  const base = { ...draft, slots: Array.from({ length: 5 }, () => ({})) };
  let roster, leaderPower;
  return slots => {
    let total = 0;
    for (const { memberCardId: member, supportCardId: support } of slots) {
      if (!members.has(member)) {
        base.slots[0].memberCardId = member;
        members.set(member, { base: power.calculateSlot(base, 0), pairs: new Map() });
      }
      const row = members.get(member);
      if (!row.pairs.has(support)) row.pairs.set(support, weights.pair(member, row.base, support));
      total += row.pairs.get(support);
    }
    // Support-only changes cannot affect the leader's conditions or targets.
    if (!roster || slots.some((slot, i) => slot.memberCardId !== roster[i].id)) {
      roster = slots.map(({ memberCardId: id }) => ({ id, member: power.card(id, 'member') }));
      leaderPower = 0;
      for (const { id } of roster) leaderPower += weights.leaderBonus(id, slots[2].memberCardId, roster);
    }
    return total + leaderPower;
  };
}

export async function createLuckCandidateSource(rules, profile, context, songs, {
  limit = 32, replacementLimit = 32, cardScope = 'owned', preserveSkillTradeoffs = false, comparisonTeam = null, onProgress, yieldControl = async () => {}, shouldStop = () => false
} = {}) {
  if (!['owned', 'reference'].includes(cardScope)) throw Error('未知的卡库范围');
  const base = createTeamDraft({ selectedSongId: songs[0].trackId, selectedDifficulty: songs[0].difficulty,
    modifiers: { ...structuredClone(profile?.account ?? {}), growth: structuredClone(profile?.inventory?.growth ?? {}) } });
  const full = resolveSearchInput(rules, base, { scope: cardScope, inventory: profile?.inventory, constraints: { bandId: context.bandId } });
  const power = createFormationCalculator(rules), t = rules.tables;
  const comparison = comparisonTeam ? arenaSavedCandidate(rules, full, comparisonTeam) : null;
  const input = supportedSkillPool(rules, full, [2]);
  const pairStrengths = new Map(), types = [...roles.keys()];
  const skillStrengths = candidate => {
    // Growth and missions are fixed for this source. Applicability depends on
    // the member/support pair, so reusing a pair needs no effect compilation.
    const keys = candidate.draft.slots.map(slot => `${slot.memberCardId}:${slot.supportCardId}`);
    if (keys.some(key => !pairStrengths.has(key))) {
      const effects = compileGekisouEffects(rules, candidate.draft, false, [2, 2, 2], power).filter(effect => effect.active);
      keys.forEach((key, slot) => pairStrengths.set(key, types.map(type => effects
        .filter(effect => effect.slotIndex === slot && effect.definition._skillEffectType === type)
        .reduce((sum, effect) => sum + effect.definition._effectValue, 0))));
    }
    return types.map((_, i) => keys.reduce((sum, key) => sum + pairStrengths.get(key)[i], 0));
  };
  const cardRoles = new Map(), pointSupports = new Set();
  for (const kind of ['member', 'support']) for (const id of input.inventory[`${kind}CardIds`]) {
    const card = power.card(id, kind), member = kind === 'member';
    const parent = member ? t.GekisouSkill : t.GekisouSupportSkill;
    const skillIds = (member ? [card._gekisouSkillID] : [card._gekisouSupportSkillId01, card._gekisouSupportSkillId02])
      .filter(id => parent.some(p => p._id === id && p._gekisouMissionType === 2));
    const rank = member ? null : power.resolveGrowth(card, 'Support', input.draft.modifiers.growth[id]).rankRow;
    const actualLevel = skillId => member ? input.draft.modifiers.growth[id]?.gekisouSkillLevel ?? 1
      : rank[card._gekisouSupportSkillId01 === skillId ? '_gekisouSupportSkill01Level' : '_gekisouSupportSkill02Level'];
    const table = member ? t.GekisouSkillEffect : t.GekisouSupportSkillEffect;
    const field = member ? '_gekisouSkillID' : '_gekisouSupportSkillID';
    const effects = table.filter(e => skillIds.includes(e[field]) && e._level === actualLevel(e[field]));
    if (!member && effects.some(e => luckPointEffects.has(e._skillEffectType))) pointSupports.add(id);
    cardRoles.set(id, [...new Set(effects.map(e => roles.get(e._skillEffectType) ?? '其他 LUCK'))]);
  }
  const members = input.inventory.memberCardIds, supports = input.inventory.supportCardIds;
  const luckMembers = members.filter(id => cardRoles.get(id).length);
  const luckSupports = supports.filter(id => cardRoles.get(id).length);
  // Stack point sources even if they share a mechanism. When fewer than
  // five are available, fill the remaining slots from the full inventory.
  const tasks = [{ family: '综合力与队长', members: [], supports: [] }];
  if (pointSupports.size) tasks.push({ family: 'LUCK 抢段', members: [],
    supports: pointSupports.size < 5 ? [...pointSupports] : [], supportPool: pointSupports.size >= 5 ? pointSupports : null });
  tasks.push(
    ...members.map(id => ({ family: cardRoles.get(id).join('＋') || '普通成员技能', members: [id], supports: [] })),
    ...supports.map(id => ({ family: cardRoles.get(id).join('＋') || '普通留影技能', members: [], supports: [id] })));
  // Two-source constraints retain synergies that single-card seeds lose.
  for (const member of luckMembers) for (const support of luckSupports) tasks.push({
    family: '成员与留影组合', members: [member], supports: [support]
  });
  for (let a = 0; a < luckSupports.length; a++) for (let b = a + 1; b < luckSupports.length; b++) {
    if (cardRoles.get(luckSupports[a]).join() === cardRoles.get(luckSupports[b]).join()) continue;
    tasks.push({ family: '留影机制组合', members: [], supports: [luckSupports[a], luckSupports[b]] });
  }
  const focusedCharacters = new Set(luckMembers.map(id => power.card(id, 'member')._characterID));
  const focused = new Set(members.filter(id => luckMembers.includes(id) || !focusedCharacters.has(power.card(id, 'member')._characterID)));
  const seedSongs = [...new Map(songs.map(song => {
    const music = t.LiveMusic.find(m => `music-${m._id}` === song.trackId);
    return [JSON.stringify([music._musicType, music._bestMusicTagIDs]), song];
  })).values()];
  const grid = createGridPairingFactory({ compact: false });
  const generated = [];
  let completed = 0;
  outer: for (const song of seedSongs) {
    const current = { ...input, draft: { ...input.draft, selectedSongId: song.trackId, selectedDifficulty: song.difficulty } };
    const models = await compilePairingModels(rules, current, { yieldControl, leaderIds: input.leaderIds });
    const teamPower = createLuckTeamPower(power, current.draft);
    for (const focus of [false, true]) {
      const choices = models.map((model, index) => {
        const edges = focus ? model.edges.filter(edge => focused.has(edge.member)) : model.edges;
        const weights = Float64Array.from(edges, edge => edge.weight);
        const maximum = weights.reduce((max, value) => Math.max(max, Math.abs(value)), 0);
        return { model, index, edges, weights, maximum, ceiling: Infinity, single: new Map() };
      });
      let byCeiling;
      for (const task of tasks) {
        if (shouldStop()) break outer;
        const cards = [...task.members, ...task.supports];
        const everyLeader = !cards.length;
        // Emit unrestricted seeds in their original order. For a constrained
        // winner, try the strongest upper bounds first to rule out more solves.
        if (!everyLeader) byCeiling ??= [...choices].sort((a, b) => b.ceiling - a.ceiling);
        let best, bestIndex;
        for (const choice of everyLeader ? choices : byCeiling) {
          const { model, index, edges, weights, maximum } = choice;
          // Power is integral. An earlier leader wins an exact tie, while a
          // later one must gain at least one point. Single-card solves also
          // bound every stricter task requiring the same card.
          const minimum = !everyLeader && best ? best.power + Number(index > bestIndex) : -Infinity;
          if (choice.ceiling < minimum || cards.some(id => choice.single.get(id) < minimum)) continue;
          const required = [...new Set([model.leader, ...task.members])];
          const match = task.supportPool
            ? grid(edges.filter(edge => task.supportPool.has(edge.support)), required, task.supports)()
            : grid(edges, required, task.supports)(weights, maximum);
          if (everyLeader && !task.supportPool) choice.ceiling = match?.weight ?? -Infinity;
          if (cards.length === 1) choice.single.set(cards[0], match?.weight ?? -Infinity);
          if (!match || match.weight < minimum) continue;
          const draft = draftFromPairing(current, model.leader, match.edges, true);
          const value = model.powerIsUpperBound ? teamPower(draft.slots) : match.weight;
          if (value < minimum) continue;
          const candidate = { id: stableSnapshotHash(draft.slots), name: task.family, family: focus ? `LUCK 成员 · ${task.family}` : task.family, draft, power: value };
          if (!everyLeader || !best || value > best.power) { best = candidate; bestIndex = index; }
          if (everyLeader) generated.push(candidate);
        }
        if (best) generated.push(best);
        completed++;
        onProgress?.({ phase: 'generate', completed, total: seedSongs.length * tasks.length * 2, candidates: generated.length });
        await yieldControl();
      }
    }
  }
  const seeds = selectLuckSeeds(generated, limit);
  const candidates = seeds.map(row => row.id === comparison?.id ? { ...row, comparison: comparison.comparison } : row);
  if (comparison && !candidates.some(row => row.id === comparison.id)) candidates.push(comparison);
  const seen = new Set(candidates.map(c => c.id));
  const pending = new Map(), expanded = new Set();
  return {
    candidates, seeds, comparisonId: comparison?.id ?? null, excludedSkills: input.excludedSkills,
    generated: new Set([...generated.map(c => c.id), ...(comparison ? [comparison.id] : [])]).size,
    complete: completed === seedSongs.length * tasks.length * 2,
    get pending() { return pending.size; },
    get expanded() { return expanded.size; },
    async neighbours(leaders, remaining = 16) {
      if (!remaining) return [];
      const proposals = [];
      for (const candidate of leaders) {
        if (expanded.has(candidate.id)) continue;
        const replacements = [], teamPower = createLuckTeamPower(power, candidate.draft);
        for (let i = 0; i < 5; i++) {
          // Commit a neighbourhood only after every requested leader has been
          // visited. Interrupted proposals must not enter `seen` or disappear
          // from the next attempt when the session resumes.
          if (shouldStop()) return null;
          for (const { slots, name, id: cardId } of arenaSlotReplacements(candidate.draft.slots, i, input.inventory, power)) {
            if (input.leaderIds && !input.leaderIds.includes(slots[2].memberCardId)) continue;
            const id = stableSnapshotHash(slots);
            if (seen.has(id) || pending.has(id)) continue;
            const family = cardId ? cardRoles.get(cardId).join('＋') || `普通${name}` : name;
            const row = { id, draft: { ...candidate.draft, slots }, family, name: family, power: teamPower(slots) };
            (cardId ? replacements : proposals).push(row);
          }
          await yieldControl();
        }
        // This is the declared finite neighbourhood, not the dequeue batch
        // size. Keep every captain/pairing variant and balance card changes
        // across mechanisms before power. Every selected proposal is queued.
        proposals.push(...selectLuckSeeds(replacements, replacementLimit));
        if (preserveSkillTradeoffs) proposals.push(...luckSkillTradeoffs(replacements, skillStrengths));
      }
      if (shouldStop()) return null;
      for (const row of proposals) pending.set(row.id, row);
      leaders.forEach(row => expanded.add(row.id));
      const result = selectLuckSeeds([...pending.values()], remaining);
      for (const row of result) { pending.delete(row.id); seen.add(row.id); }
      return result;
    }
  };
}

/** Saved formations keep their original pairings and leader for both mission types. */
export function arenaSavedCandidate(rules, input, comparisonTeam) {
  // Only the formation transfers. Every candidate shares this search's
  // inventory growth, account bonuses, stage, song and performance inputs.
  const draft = { ...input.draft, slots: structuredClone(comparisonTeam.draft.slots) };
  const compatibility = checkTeamCompatibility(draft, { rules,
    allowedMemberIds: input.inventory.memberCardIds, allowedSupportIds: input.inventory.supportCardIds });
  if (!compatibility.compatible) throw Error(`自配队无法参与当前比较：${compatibility.issues[0].message}`);
  // Score alongside the other candidates so an unsupported captain only
  // excludes the saved comparison, without replacing it or aborting the job.
  return { id: stableSnapshotHash(draft.slots), name: '自配队对照', family: '自配队对照', draft,
    comparison: { id: comparisonTeam.id, name: comparisonTeam.name } };
}
