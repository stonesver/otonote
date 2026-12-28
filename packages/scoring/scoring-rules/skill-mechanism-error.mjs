/** Only a known capability gap may exclude a candidate. Invalid data and
 * programming errors remain failures, rather than silently losing coverage. */
export class UnsupportedSkillMechanismError extends Error {
  constructor(message, detail = {}) {
    super(message);
    this.name = 'UnsupportedSkillMechanismError';
    this.code = 'unsupported_skill_mechanism';
    this.detail = detail;
  }
}

export function skillMechanismIssue(error) {
  if (!(error instanceof UnsupportedSkillMechanismError)) throw error;
  return { code: error.code, message: error.message, ...error.detail };
}

/** Old releases use only runtime validation. A projected release needs a
 * decision for the exact level used, after rank and mission resolution. */
export function requireSkillLevel(rules, family, skillId, level, sourceCardId) {
  const projection = rules.skillSemantics;
  if (projection === undefined) return;
  if (projection.sourceReleaseId !== rules.sourceReleaseId) throw new Error('Skill semantics release mismatch');
  const key = `${family}:${skillId}:${level}`;
  const entry = projection.levels[key];
  if (entry?.status === 'conditional') return entry;
  if (entry?.status !== 'blocked') throw new Error(`Missing or invalid skill semantics for ${key}`);
  // A missing master reference is malformed data. A new effect code can
  // legitimately lack a phase mapping until its implementation is reviewed.
  const missing = entry.reasonCodes.find(code => code.startsWith('missing_') && !code.startsWith('missing_effect_phase:'));
  if (missing) throw new Error(`Invalid skill data for ${key}: ${missing}`);
  throw new UnsupportedSkillMechanismError(`Unsupported skill mechanism ${key}: ${entry.reasonCodes.join(', ')}`, {
    sourceCardId, family, skillId, level, mechanismId: entry.mechanismId, reasonCodes: entry.reasonCodes,
  });
}

/** Only levels reachable at the chosen rank are candidates for scoring. */
export function skillReferences(rules, sourceCardId, growth = {}) {
  const t = rules.tables;
  const member = sourceCardId.startsWith('member-card-');
  const kind = member ? 'Member' : 'Support';
  const id = Number(sourceCardId.split('-').at(-1));
  const card = t[kind + 'Card'].find(row => row._id === id);
  if (!card) throw new Error(`Unknown card ${sourceCardId}`);
  const group = member ? card._memberCardRankGroup : card._supportCardRankGroup;
  const rank = t[kind + 'CardRank'].find(row => row._group === group && row._rank === (growth.rank ?? 1));
  if (!rank) throw new Error(`Missing rank for ${sourceCardId}`);
  const references = [];
  function add(family, skillId, level) {
    if (!skillId || !level) return;
    const missionType = family.startsWith('Gekisou')
      ? t[family].find(row => row._id === skillId)?._gekisouMissionType ?? null : null;
    references.push({ family, skillId, level, sourceCardId, missionType });
  }
  if (member) {
    add('LeaderSkill', card._leaderSkillID, rank._leaderSkillLevel);
    add('LiveSkill', card._liveSkillID, growth.skillLevel ?? 1);
    add('GekisouSkill', card._gekisouSkillID, growth.gekisouSkillLevel ?? 1);
  } else {
    for (const slot of ['01', '02']) {
      add('SupportSkill', card[`_supportSkillId${slot}`], rank[`_supportSkill${slot}Level`]);
      add('GekisouSupportSkill', card[`_gekisouSupportSkillId${slot}`], rank[`_gekisouSupportSkill${slot}Level`]);
    }
  }
  return references;
}
