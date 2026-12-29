import { isBandTarget } from './skill-condition-program.mjs';
import { UnsupportedSkillMechanismError, requireSkillLevel } from './skill-mechanism-error.mjs';
import {
  createCardPowerBP, createCardPowerInt, addCardPower,
  multiplyCardPower, floorCardPower, cardPowerPoints
} from "./card-power.mjs";
import { createEventPipeline } from "./event-rules.mjs";
import { scoringRulesAvailable, referenceScoringRules } from '../scoring-release-gate.mjs';

import {bandItemEffects} from './band-item-totals.mjs';

export const POWER_COMPONENTS = ["performance", "technic", "visual"];
const masterComponents = ["performance", "technic", "visual"];
const zero = () => createCardPowerInt(0, 0, 0);
const uniform = (n) => createCardPowerInt(n, n, n);
const rate = (values) => createCardPowerBP(...values);
const sum = (values) => values.reduce(addCardPower, zero());
const bonus = (base, values) => floorCardPower(multiplyCardPower(base, rate(values)));
const f32 = Math.fround;

export function requireInteger(value, name, min = 0, max = 2147483647) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${name}: expected integer ${min}–${max}`);
  }
  return value;
}

function required(rows, predicate, name) {
  const row = rows.find(predicate);
  if (!row) throw new RangeError(`Master input not found: ${name}`);
  return row;
}

// Player.SetupCharacter initializes ranks from MasterCharacterBox.GetPlayableCharacters.
export function rankableCharacters(tables) {
  return tables.Character.filter((character) => character._isNonPlayable !== true);
}

export function createFormationCalculator(rules, { eventAdapters = [] } = {}) {
  if (rules?.schemaVersion !== 1 || !scoringRulesAvailable(rules, rules.sourceReleaseId)) {
    throw new Error("Unsupported production rule profile");
  }
  const t = rules.tables;
  const index = (name) => new Map(t[name].map((r) => [r._id, r]));
  const members = index("MemberCard"), supports = index("SupportCard");
  const characters = index("Character"), targets = index("SkillTarget");
  const rankCharacters = rankableCharacters(t);
  const liveSkills = index("LiveSkill");
  const gekisouSkills = index("GekisouSkill");
  const parameters = new Map(t.Parameter.map((r) => [r._id, Number(r._value)]));
  const param = (name) => requireInteger(parameters.get(name), name);
  // A calculator is bound to one release. Preserve first-row lookup semantics
  // while removing repeated linear scans for every edge in the pair matrix.
  const firstIndex = (rows, first, second) => {
    const result = new Map();
    for (const row of rows) {
      const a = row[first], b = row[second];
      // Match the original strict-equality predicate, including field types.
      if (a !== a || b !== b) continue;
      if (!result.has(a)) result.set(a, new Map());
      const group = result.get(a);
      if (!group.has(b)) group.set(b, row);
    }
    return result;
  };
  const ranks = Object.fromEntries(['Member','Support'].map(kind => [kind, firstIndex(t[`${kind}CardRank`], '_group', '_rank')]));
  const levels = Object.fromEntries(['Member','Support'].map(kind => [kind, firstIndex(t[`${kind}CardLevel`], '_group', '_level')]));
  const limits = firstIndex(t.MemberCardLevelLimit, '_rarity', '_awakeCount');
  const awakes = firstIndex(t.MemberCardAwake, '_group', '_awakeCount');
  const indexed = (table, first, second, name) => {
    const row = table.get(first)?.get(second);
    if (!row) throw new RangeError(`Master input not found: ${name}`);
    return row;
  };
  const idPatterns = new Map(['member','support','music'].map(kind => [kind, new RegExp(`^(?:${kind}-(?:card-)?)?([0-9]+)$`)]));
  const id = (value, kind) => {
    const match = (idPatterns.get(kind) ?? new RegExp(`^(?:${kind}-(?:card-)?)?([0-9]+)$`)).exec(String(value));
    if (!match) throw new RangeError(`Invalid ${kind} id: ${value}`);
    return Number(match[1]);
  };
  const card = (value, kind) => {
    const row = (kind === "member" ? members : supports).get(id(value, kind));
    if (!row) throw new RangeError(`Unknown ${kind}: ${value}`);
    return row;
  };
  const getRank = (row, kind, rank) => indexed(ranks[kind], row[`_${kind.toLowerCase()}CardRankGroup`], rank,
    `${kind} rank ${rank}`);

  function resolveGrowth(row, kind, input = {}) {
    const rank = requireInteger(input.rank ?? 1, "rank", 1, 5);
    const rankRow = getRank(row, kind, rank);
    const awake = kind === "Member" ? requireInteger(input.awake ?? 1, "awake", 1, 5) : 1;
    const maxLevel = kind === "Member"
      ? indexed(limits, row._rarity, awake,
        "member level limit")._limitLevel
      : rankRow._limitLevel;
    const level = requireInteger(input.level ?? maxLevel, "level", 1, maxLevel);
    const levelRow = indexed(levels[kind], row[`_${kind.toLowerCase()}CardLevelGroup`], level,
    `${kind} level ${level}`);
    const awakeRow = kind === "Member" ? indexed(awakes, row._memberCardAwakeGroup, awake, "awake") : null;
    const values = masterComponents.map((key) => {
      const max = row[`_${key}PowerMax`];
      // Level: integer product -> float32 -> /10000 -> floor. Rank uses
      // the same order. Awake instead divides the rate before multiplying.
      const leveled = Math.floor(f32(f32(max * levelRow[`_${key}Rate`]) / 10000));
      if (kind === "Support") return leveled; // BP, never absolute points.
      const ranked = Math.floor(f32(f32(max * rankRow[`_${key}Rate`]) / 10000));
      const awakened = Math.floor(f32(f32(f32(awakeRow[`_${key}Rate`]) / 10000) * f32(max)));
      return leveled + ranked + awakened;
    });
    return { rank, awake, level, rankRow, values };
  }

  function matchesTarget(member, targetId) {
    const target = targets.get(targetId);
    if (!target || target._skillTargetType !== 3) throw new Error(`Unsupported power target ${targetId}`);
    const character = characters.get(member._characterID);
    if (!character) throw new Error(`Unknown character ${member._characterID}`);
    if (target._characterID && target._characterID !== member._characterID) return false;
    if (target._bandID && target._bandID !== character._bandID) return false;
    if (target._cardType && target._cardType !== member._cardType) return false;
    if (target._tagID && !member._bestMusicTagIDs.includes(target._tagID)) return false;
    const categories = target._liveSkillCategories ?? [];
    // Display categories group multiple mechanics under one UI label. Leader
    // targets match the actual category (e.g. simple vs combo/accuracy), not it.
    if (categories.length && !categories.some((c) =>
      liveSkills.get(member._liveSkillID)?._skillCategories?.includes(c))) return false;
    if (target._gekisouMissionType) {
      if (![1,2,3].includes(target._gekisouMissionType)) throw new Error(`Unsupported power mission target ${targetId}`);
      const skill = gekisouSkills.get(member._gekisouSkillID);
      if (!skill) throw new Error(`Unknown Gekisou skill ${member._gekisouSkillID}`);
      if (skill._gekisouMissionType !== target._gekisouMissionType) return false;
    }
    if (target._gekisouSkillCategories?.length) {
      throw new Error(`Unsupported power target mechanism ${targetId}`);
    }
    return true;
  }

  function formationTargetCount(condition, formation, leaderId) {
    const othersOnly = condition?._skillCumulativeConditionType === 3001;
    if (!condition || (!othersOnly && condition._skillCumulativeConditionType !== 3000)
      || (othersOnly && (condition._maxCumulativeCount !== 4 || condition._conditionTargetIDs.length !== 1
        || !isBandTarget(targets.get(condition._conditionTargetIDs[0]))))
      || condition._conditionValues.length !== 1 || condition._conditionValues[0] !== 1
      || !condition._conditionTargetIDs.length || !Number.isInteger(condition._maxCumulativeCount) || condition._maxCumulativeCount < 1) {
      throw new UnsupportedSkillMechanismError('Unsupported leader cumulative condition');
    }
    // The source card stays the same for every beneficiary, including the leader.
    const leader = othersOnly ? card(leaderId, 'member') : null;
    return Math.min(condition._maxCumulativeCount, formation.filter(row => row && (!othersOnly || row.member._id !== leader._id) &&
      condition._conditionTargetIDs.some(id => matchesTarget(row.member, id))).length);
  }
  function leaderCondition(group, formation) {
    const sets = t.SkillConditionSet.filter(row => row._group === group);
    if (sets.length !== 1 || sets[0]._conditionIds.length !== 1) throw new UnsupportedSkillMechanismError(`Unsupported conditional power condition ${group}`);
    const condition = t.SkillCondition.find(row => row._id === sets[0]._conditionIds[0]);
    if (condition?._conditionType !== 3000 || condition._conditionValues.length || !condition._conditionTargetIDs.length) throw new UnsupportedSkillMechanismError(`Unsupported conditional power condition ${group}`);
    const match = formation.some(row => row && condition._conditionTargetIDs.some(id => matchesTarget(row.member, id)));
    return match === Boolean(condition._isPositive);
  }
  function effectRates(member, effects, formation = [], leaderUpperBound = false, leaderId, vacancies = Infinity) {
    const values = [0, 0, 0];
    for (const effect of effects) {
      const semantics = effect._leaderSkillID != null && rules.skillSemantics
        ? requireSkillLevel(rules, 'LeaderSkill', effect._leaderSkillID, effect._level, leaderId) : null;
      const conditional = effect._skillEffectType >= 1500 && effect._skillEffectType <= 1503;
      if (!conditional && effect._skillCumulativeConditionID) throw new UnsupportedSkillMechanismError(`Unsupported conditional power effect ${effect._id}`, { effectId: effect._id });
      // A verified ID=0 branch returns one without a counter. Both exact
      // power and the search relaxation must leave its multiplier unchanged.
      const countMembers = conditional && !(effect._skillCumulativeConditionID === 0 && semantics?.identityWithoutCondition === true);
      const cumulative = countMembers && effect._skillCumulativeConditionID
        ? t.SkillCumulativeCondition.find(row => row._id === effect._skillCumulativeConditionID) : null;
      if (countMembers && effect._skillCumulativeConditionID && !cumulative) throw new Error(`Missing leader cumulative condition ${effect._skillCumulativeConditionID}`);
      let count, active;
      try {
        count = countMembers ? formationTargetCount(cumulative, formation, leaderId) : 1;
        active = !effect._skillConditionGroup || leaderCondition(effect._skillConditionGroup, formation);
      } catch (error) {
        if (error instanceof UnsupportedSkillMechanismError) error.detail.effectId = effect._id;
        throw error;
      }
      const type = conditional ? effect._skillEffectType - 500 : effect._skillEffectType;
      const component = { 1001: 1, 1002: 2, 1003: 0 }[type];
      if (type !== 1000 && component === undefined) {
        const message = `Unsupported power effect ${effect._skillEffectType}`;
        if (effect._leaderSkillID == null) throw new Error(message);
        throw new UnsupportedSkillMechanismError(message, { effectId: effect._id, skillId: effect._leaderSkillID, sourceCardId: leaderId });
      }
      if (!active && !leaderUpperBound) continue;
      if (effect._skillTargetIDs.length && !effect._skillTargetIDs.some((n) => matchesTarget(member, n))) continue;
      const value = effect._effectValue * (countMembers && leaderUpperBound ? Math.min(cumulative._maxCumulativeCount, count + vacancies) : count);
      if (type === 1000) values.forEach((_, i) => { values[i] += value; });
      else values[component] += value;
    }
    return values;
  }

  function effectsForLeader(leader) {
    const effects = t.LeaderSkillEffect.filter(r => r._leaderSkillID === leader.member._leaderSkillID
      && r._level === leader.memberGrowth.rankRow._leaderSkillLevel);
    if (!effects.length) throw new Error("Missing leader effects");
    return effects;
  }
  const typeLinkRate = (member, support, growth) => support && support._cardType === member._cardType
    ? param("type_link_base_bonus_rate") + growth.rankRow._cardTypeLinkBonusRate : 0;

  // Ordinary and challenge yield have independent member and support power
  // modifiers. Keep the native per-component floors for each additive term.
  function eventPairWeights(draft) {
    const event = createEventPipeline(rules, draft.modifiers?.event, eventAdapters);
    const supports = new Map(), leaders = new Map(), bases = new Map();
    function pair(memberId, slot, supportId) {
      const member = card(memberId, 'member');
      if (!bases.has(memberId)) {
        const { performance, technic, visual } = slot.bonusBase;
        bases.set(memberId, createCardPowerInt(performance, technic, visual));
      }
      const base = bases.get(memberId);
      if (!supports.has(supportId)) {
        const support = card(supportId, 'support');
        const growth = resolveGrowth(support, 'Support', draft.modifiers?.growth?.[supportId]);
        const rates = event.apply('support_power', growth.values, { draft, member, support, slotIndex: 0 });
        rates.forEach(v => requireInteger(v, 'event support power'));
        supports.set(supportId, { support, growth, rates });
      }
      const { support, growth, rates } = supports.get(supportId);
      const link = typeLinkRate(member, support, growth);
      return slot.total.total + cardPowerPoints(bonus(base, rates)).total
        + (link ? cardPowerPoints(bonus(base, [link, link, link])).total : 0);
    }
    function leaderBonus(memberId, leaderId, roster) {
      if (!leaders.has(leaderId)) {
        const member = card(leaderId, 'member');
        const memberGrowth = resolveGrowth(member, 'Member', draft.modifiers?.growth?.[leaderId]);
        leaders.set(leaderId, { member, effects: effectsForLeader({ member, memberGrowth }) });
      }
      const leader = leaders.get(leaderId), member = card(memberId, 'member');
      // A pairing relaxation does not know all five members. A complete
      // neighbour does, so evaluate its conditional leader at the real count.
      const rates = effectRates(member, leader.effects, roster ?? (member === leader.member ? [leader] : [{member}, leader]), !roster, leaderId);
      return cardPowerPoints(bonus(bases.get(memberId), rates)).total;
    }
    return { pair, leaderBonus };
  }

  // One vacant slot adds at most one target. An optional member must
  // consume its own vacancy on every edge in its row. Floor each bonus
  // before subtraction, just as in the original event pairing weights.
  function leaderAdjustment(draft, leaderId) {
    const member = card(leaderId, 'member');
    const memberGrowth = resolveGrowth(member, 'Member', draft.modifiers?.growth?.[leaderId]);
    const effects = effectsForLeader({ member, memberGrowth });
    const rows = new Map();
    function rowFor(id) {
      if (!rows.has(id)) {
        const slots = Array.from({length: 5}, () => ({memberCardId:null, supportCardId:null}));
        slots[0].memberCardId = id;
        const {performance, technic, visual} = calculateSlot({...draft, slots}, 0).bonusBase;
        const base = createCardPowerInt(performance, technic, visual);
        const row = {member:card(id, 'member')};
        const points = (team, upper, open) => cardPowerPoints(bonus(base,
          effectRates(row.member, effects, team, upper, leaderId, open))).total;
        rows.set(id, {row, points, maximum:points([row], true)});
      }
      return rows.get(id);
    }
    return members => {
      const required = members.map(id => rowFor(id).row);
      return id => {
        const {row, points, maximum} = rowFor(id);
        const team = required.includes(row) ? required : [...required, row];
        return points(team, team.length < 5, 5 - team.length) - maximum;
      };
    };
  }

  function calculate(draft, { sourceReleaseId = rules.sourceReleaseId, slotOnly, leaderUpperBound = false } = {}) {
    if (sourceReleaseId !== rules.sourceReleaseId) throw new Error("release_mismatch");
    if (!Array.isArray(draft?.slots) || draft.slots.length !== 5) throw new Error("Exactly five slots required");
    const modifiers = draft.modifiers ?? {};
    const event = createEventPipeline(rules, modifiers.event, eventAdapters);
    for (const name of ["growth", "characterRanks", "bandItems", "bandItemTotals"]) {
      const value = modifiers[name];
      if (value !== undefined && (!value || typeof value !== "object" || Array.isArray(value))) {
        throw new TypeError(`Invalid settings: ${name}`);
      }
    }
    const resolved = draft.slots.map((slot, slotIndex) => {
      if (!slot.memberCardId) {
        if (slot.supportCardId) throw new Error(`Slot ${slotIndex + 1}: support needs a member`);
        return null;
      }
      const member = card(slot.memberCardId, "member");
      const support = slot.supportCardId ? card(slot.supportCardId, "support") : null;
      const memberGrowth = resolveGrowth(member, "Member", modifiers.growth?.[slot.memberCardId]);
      const supportGrowth = support ? resolveGrowth(support, "Support", modifiers.growth?.[slot.supportCardId]) : null;
      return { slotIndex, member, support, memberGrowth, supportGrowth };
    });
    for (const kind of ["member", "support"]) {
      const ids = resolved.filter((r) => r?.[kind]).map((r) => r[kind]._id);
      if (new Set(ids).size !== ids.length) throw new Error(`Duplicate ${kind} card in formation`);
    }
    const characterIds = resolved.filter(Boolean).map((r) => r.member._characterID);
    if (new Set(characterIds).size !== characterIds.length) throw new Error("Duplicate character: 同名角色不能同时上阵");
    const song = event.apply("song_context", draft.selectedSongId ? required(t.LiveMusic,
      (r) => r._id === id(draft.selectedSongId, "music"), "song") : null, { draft });
    const leader = resolved[2]; // SingletonCardParameterCalculator 0x6084f2c
    const leaderEffects = leader ? effectsForLeader(leader) : [];
    const bandEffects = bandItemEffects(rules,modifiers);
    const rankValues = rankCharacters.map((c) => requireInteger(modifiers.characterRanks?.[c._id] ?? 1,
      "character rank", 1, 50));
    const totalRank = rankValues.reduce((a, b) => a + b, 0);
    const totalRankBonus = [...t.CharacterTotalRank].filter((r) => r._totalRank <= totalRank)
      .sort((a, b) => b._totalRank - a._totalRank)[0]?._bonus ?? 0;
    const vipRank = requireInteger(modifiers.tgwCardRank ?? 1, "T.G.W rank", 1, 21);
    const vip = t.VipRankBonus.find((r) => r._vipRank === vipRank && r._vipBonusType === 7);
    const vipValue = vip?._value ?? vip?._bonusValue;
    if (vipRank !== 1 && !Number.isSafeInteger(vipValue)) throw new Error(`Missing T.G.W bonus ${vipRank}`);

    const slots = resolved.map((entry) => {
      if (!entry || slotOnly != null && entry.slotIndex !== slotOnly) return null;
      const { member, support, memberGrowth, supportGrowth, slotIndex } = entry;
      const memberValues = event.apply("member_power", memberGrowth.values, { draft, member, support, slotIndex });
      if (!Array.isArray(memberValues) || memberValues.length !== 3) throw new Error("Invalid event member power");
      memberValues.forEach(v => requireInteger(v, "event member power"));
      const memberBase = createCardPowerInt(...memberValues);
      const rank = modifiers.characterRanks?.[member._characterID] ?? 1;
      const rankBonus = required(t.CharacterRank, (r) => r._rank === rank, "character rank")._bonus;
      // Native memory comes from song panels and member/support collection levels,
      // not a per-character uniform input. Its verified Master tables are empty.
      // Preserve legacy draft data, but do not let this unsupported override score.
      // See docs/reference/calculation-search.md for the version-bound evidence.
      const memory = zero();
      const characterRank = uniform(rankBonus), characterTotalRank = uniform(totalRankBonus);
      // CalculateSlotPower sp+0x958: member + both rank bonuses + memory.
      // Each percentage below independently uses this base, before other bonuses.
      const base = sum([memberBase, characterRank, characterTotalRank, memory]);
      const supportRates = event.apply("support_power", supportGrowth?.values ?? [0, 0, 0], { draft, member, support, slotIndex });
      if (!Array.isArray(supportRates) || supportRates.length !== 3) throw new Error("Invalid event support power");
      supportRates.forEach(v => requireInteger(v, "event support power"));
      const linkRate = typeLinkRate(member, support, supportGrowth);
      // CustomMemberCard.get_MusicType returns MasterMemberCard._cardType,
      // not the character's band (0x62f6b90 / 0x58f0860).
      const musicType = member._cardType;
      const musicRate = song && (musicType === 99 || song._musicType === 99 || song._musicType === musicType)
        ? param("music_type_base_bonus_rate") + memberGrowth.rankRow._musicTypeBonusRate : 0;
      const tagRate = song && member._bestMusicTagIDs.some((tag) => song._bestMusicTagIDs.includes(tag))
        ? param("music_tag_base_bonus_rate") + memberGrowth.rankRow._musicTagBonusRate : 0;
      const rates = {
        support: supportRates,
        typeLink: [linkRate, linkRate, linkRate],
        bandItems: effectRates(member, bandEffects),
        leader: effectRates(member, leaderEffects, resolved, leaderUpperBound, draft.slots[2].memberCardId),
        musicType: [musicRate, musicRate, musicRate],
        musicTag: [tagRate, tagRate, tagRate],
        tgw: [vipValue ?? 0, vipValue ?? 0, vipValue ?? 0]
      };
      const breakdown = { member: memberBase, characterRank, characterTotalRank, memory,
        ...Object.fromEntries(Object.entries(rates).map(([name, values]) => [name, bonus(base, values)])) };
      return {
        slotIndex, memberCardId: draft.slots[slotIndex].memberCardId, supportCardId: draft.slots[slotIndex].supportCardId ?? null,
        growth: { member: { level: memberGrowth.level, rank: memberGrowth.rank, awake: memberGrowth.awake },
          support: supportGrowth ? { level: supportGrowth.level, rank: supportGrowth.rank } : null },
        bonusBase: cardPowerPoints(base), ratesBP: rates,
        breakdown: Object.fromEntries(Object.entries(breakdown).map(([k, v]) => [k, cardPowerPoints(v)])),
        total: cardPowerPoints(sum(Object.values(breakdown)))
      };
    });
    if (slotOnly != null) return slots[slotOnly];
    const breakdown = {};
    for (const slot of slots.filter(Boolean)) {
      for (const [name, value] of Object.entries(slot.breakdown)) {
        const total = breakdown[name] ??= { performance: 0, technic: 0, visual: 0, total: 0 };
        for (const key of [...POWER_COMPONENTS, "total"]) total[key] += value[key];
      }
    }
    const total = { performance: 0, technic: 0, visual: 0, total: 0 };
    for (const value of Object.values(breakdown)) for (const key of Object.keys(total)) total[key] += value[key];
    return { status: referenceScoringRules(rules) ? 'estimated' : 'code_calculated', verificationStatus: rules.verificationStatus, sourceReleaseId,
      ruleSetVersion: rules.ruleSetVersion, leaderSlotIndex: 2, total, breakdown, slots, event: event.context,
      assumptions: ["Unspecified growth: rank 1, awake 1, maximum level at that awake/rank",
        "Unspecified character ranks: 1; T.G.W: 1; instruments: 0", event.context.id == null ? "No event power bonus" : `Event ${event.context.id} applied by version-bound adapter`] };
  }
  // Pair matrices need one slot, not a second leader slot and a formation-wide
  // report. Use the identical validated arithmetic, without those allocations.
  const calculateSlot = (draft, slotIndex) => calculate(draft, { slotOnly: requireInteger(slotIndex, 'slot index', 0, 4) });
  // Conditional formation bonuses couple all five pairs. Only the search model
  // uses this relaxation; displayed and scored teams always use actual counts.
  const calculateSlotUpperBound = (draft, slotIndex) => calculate(draft, { slotOnly: requireInteger(slotIndex, 'slot index', 0, 4), leaderUpperBound: true });
  const leaderDependsOnFormation = value => t.LeaderSkillEffect.some(row => row._leaderSkillID === card(value, 'member')._leaderSkillID && (row._skillConditionGroup || row._skillCumulativeConditionID));
  return { calculate, calculateSlot, calculateSlotUpperBound, leaderAdjustment, eventPairWeights, leaderDependsOnFormation, resolveGrowth, card, matchesTarget, effectRates };
}
