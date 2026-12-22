import { createFormationCalculator } from '../../../packages/scoring/scoring-rules/formation-power.mjs';
import { createFormalSkillResolver } from '../../../packages/scoring/scoring-rules/formal-skills.mjs';
import { compileGekisouEffects } from '../../../packages/scoring/scoring-rules/gekisou-skill-runtime.mjs';
import { UnsupportedSkillMechanismError } from '../../../packages/scoring/scoring-rules/skill-mechanism-error.mjs';
import { luckPointEffects } from './arena-luck-candidates.mjs';

export const luckReferenceLevels = Object.freeze([
  { id: 'developing', label: '技能初阶', level: 1 },
  { id: 'intermediate', label: '技能进阶', level: 3 },
  { id: 'maximum', label: '技能满级', level: 5 }
]);

function referenceDraft(power, seed, level) {
  const growth = {};
  for (const { memberCardId, supportCardId } of seed.slots) {
    growth[memberCardId] = { ...seed.modifiers.growth[memberCardId], skillLevel: level, gekisouSkillLevel: level };
    const support = power.card(supportCardId, 'support');
    const resolved = power.resolveGrowth(support, 'Support', { rank: level });
    growth[supportCardId] = { rank: level, level: resolved.level };
  }
  return { ...seed, modifiers: { ...seed.modifiers, growth } };
}

/** Fixed before candidate exploration, independent of the player's inventory.
 * Each benchmark position can use the same legal team. */
export function createLuckReferenceTeams(rules, candidates) {
  const power = createFormationCalculator(rules);
  const resolvers = [createFormalSkillResolver(rules), createFormalSkillResolver(rules, { judgement: 6 }),
    createFormalSkillResolver(rules, { dynamic: true })];
  return luckReferenceLevels.map(scenario => {
    const choices = [];
    for (const candidate of candidates) {
      const draft = referenceDraft(power, candidate.draft, scenario.level);
      try {
        for (const resolve of resolvers) resolve(draft);
        const effects = compileGekisouEffects(rules, draft, true, [2, 2, 2]).filter(effect => effect.active);
        const total = type => effects.filter(effect => effect.definition._skillEffectType === type).reduce((sum, effect) => sum + effect.definition._effectValue, 0);
        const value = power.calculate(draft).total.total;
        const pointCards = new Set(effects.filter(e => luckPointEffects.has(e.definition._skillEffectType)).map(e => e.sourceCardId));
        choices.push({ id: candidate.id, draft, power: value, values: [pointCards.size, total(11001), total(11002), total(2000)] });
      } catch (error) {
        if (!(error instanceof UnsupportedSkillMechanismError)) throw error;
      }
    }
    if (!choices.length) throw Error(`LUCK ${scenario.label}（${scenario.level} 阶）没有可计算的完整参考对手，当前候选均包含暂不支持的技能。`);
    const teams = ['LUCK 抢段', '涨槽', 'RUSH 点数', 'RUSH 得分'].map((role, index) => {
      const best = [...choices].sort((a, b) => b.values[index] - a.values[index] || b.power - a.power || a.id.localeCompare(b.id))[0];
      return { id: `reference-${scenario.id}-${index}`, name: `${scenario.label} · ${role}`,
        draft: structuredClone(best.draft), power: best.power };
    });
    return { ...scenario, teams };
  });
}
