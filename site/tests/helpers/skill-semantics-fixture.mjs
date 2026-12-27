/** Give synthetic rule snapshots the same family/skill/level lookup as production. */
export function attachSkillSemantics(rules) {
  const levels = {};
  for (const family of ['LiveSkill', 'SupportSkill', 'LeaderSkill', 'GekisouSkill', 'GekisouSupportSkill']) {
    const field = '_' + family[0].toLowerCase() + family.slice(1) + 'ID';
    for (const row of rules.tables[family + 'Effect']) {
      const key = [family, row[field], row._level].join(':');
      levels[key] = { status: 'conditional', mechanismId: key, reasonCodes: [] };
    }
  }
  rules.skillSemantics = { sourceReleaseId: rules.sourceReleaseId, modelVersion: 'fixture', levels };
  return levels;
}
