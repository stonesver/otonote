"""Published Master → shared skill decision → normal scoring/diagnostics."""
from copy import deepcopy
import json
from pathlib import Path
import subprocess
import tempfile
import unittest

from tools.light_compile import scoring_compatibility
from tools.scoring_content import BASELINE, bind_source_scoring_rules
from tools.skill_semantics import project_skill_semantics, review_changes


def duplicate_live_skill(tables, new_id, value):
    card = tables['MemberCard'][0]
    source = card['_liveSkillID']
    parent = next(r for r in tables['LiveSkill'] if r['_id'] == source)
    tables['MemberCard'].append(dict(card, _id=new_id, _liveSkillID=new_id))
    tables['LiveSkill'].append(dict(parent, _id=new_id))
    effects = [dict(e, _id=new_id * 10 + e['_level'], _liveSkillID=new_id, _effectValue=value)
               for e in tables['LiveSkillEffect'] if e['_liveSkillID'] == source]
    tables['LiveSkillEffect'].extend(effects)
    return effects


class SkillProjectionTests(unittest.TestCase):
    def setUp(self):
        self.rules = json.loads(BASELINE.read_bytes())
        self.tables = self.rules['tables']

    def project(self):
        projection = project_skill_semantics(self.tables, self.rules['sourceReleaseId'])
        self.rules['skillSemantics'] = projection
        return projection['levels']

    def test_parameter_changes_and_new_card_and_skill_ids_reuse_the_same_mechanism(self):
        previous = deepcopy(self.rules)
        duplicate_live_skill(self.tables, 99001, 8200)
        levels = self.project()
        for level in range(1, 6):
            entry = levels[f'LiveSkill:99001:{level}']
            self.assertEqual(entry, levels[f'LiveSkill:1:{level}'])
            self.assertEqual(entry['status'], 'conditional')
        groups = review_changes(self.rules, previous)
        self.assertEqual({g['shape']['family'] for g in groups.values()}, {'LeaderSkill', 'LiveSkill', 'GekisouSkill'})
        live, = [g for g in groups.values() if g['shape']['family'] == 'LiveSkill']
        self.assertEqual([row['cardIds'] for row in live['affected']], [[99001]] * 5)
        self.assertFalse(review_changes(self.rules))
        result = subprocess.run(['node', '--input-type=module', '-e', """
            import {readFileSync} from 'node:fs';
            import {createFormalSkillResolver} from './packages/scoring/scoring-rules/formal-skills.mjs';
            const rules = JSON.parse(readFileSync(0, 'utf8'));
            const slot = {memberCardId:'member-card-99001',supportCardId:'support-card-1'};
            const skill = createFormalSkillResolver(rules)({slots:[slot]})[0];
            console.log(JSON.stringify(skill.liveEffects[0]));
        """], input=json.dumps(self.rules), cwd=BASELINE.parents[3], text=True, capture_output=True, check=True)
        effect = json.loads(result.stdout)
        self.assertEqual(effect['id'], 990011)
        self.assertAlmostEqual(effect['rate'], .82, places=4)

    def test_one_reviewed_combination_covers_multiple_new_cards_and_target_values(self):
        card = self.tables['MemberCard'][0]
        template = self.tables['LeaderSkillEffect'][0]
        targets = self.tables['SkillTarget']
        bands = [r['_id'] for r in targets if r['_bandID']]
        attributes = [r['_id'] for r in targets if r['_cardType']]
        for i, identifier in enumerate((99001, 99002)):
            self.tables['MemberCard'].append(dict(card, _id=identifier, _leaderSkillID=identifier))
            for level in range(1, 6):
                for j, target in enumerate((bands[i], attributes[i])):
                    self.tables['LeaderSkillEffect'].append(dict(
                        template, _id=identifier * 100 + 10 * level + j, _level=level,
                        _leaderSkillID=identifier, _skillTargetIDs=[target],
                        _skillEffectType=1003, _effectValue=500 + 100 * i + 50 * level))
        levels = self.project()
        for identifier in (99001, 99002):
            for level in range(1, 6):
                decision = levels[f'LeaderSkill:{identifier}:{level}']
                self.assertEqual(decision['mechanismId'], '27bbff46e383e1f219416d6a')
                self.assertEqual(decision['status'], 'conditional')
        catalog = dict(release=dict(id=self.rules['sourceReleaseId']),
                       memberCards=[dict(id=f'member-card-{i}') for i in (99001, 99002)],
                       supportCards=[dict(id='support-card-1')])
        diagnostic = scoring_compatibility(self.rules, catalog)
        self.assertEqual(diagnostic['status'], 'compatible')
        self.assertEqual(diagnostic['leaderChecks'], 10)

    def test_dual_component_leader_uses_band_and_capped_attribute_count(self):
        t = self.tables
        for i, skill in enumerate((99001, 99002)):
            targets = [8 + i, 9 + i, 10 + i, 11 + i]
            t['MemberCard'][i]['_leaderSkillID'] = skill
            t['SkillConditionSet'].append(dict(_id=skill, _group=skill, _conditionIds=[skill]))
            t['SkillCondition'].append(dict(_id=skill, _conditionType=3000, _conditionValues=[],
                                            _isPositive=True, _conditionTargetIDs=targets))
            t['SkillCumulativeCondition'].append(dict(
                _id=skill, _skillCumulativeConditionType=3000, _conditionValues=[1],
                _conditionTargetIDs=targets, _maxCumulativeCount=2))
            for j, op in enumerate((1001, 1002, 1501, 1502)):
                t['LeaderSkillEffect'].append(dict(
                    t['LeaderSkillEffect'][0], _id=skill * 10 + j, _leaderSkillID=skill,
                    _skillEffectType=op, _effectValue=500 + i * 100 + j * 50,
                    _skillTargetIDs=[3 + i] if j < 2 else [], _skillConditionGroup=0 if j < 2 else skill,
                    _skillCumulativeConditionID=0 if j < 2 else skill))
        levels = self.project()
        for skill in (99001, 99002):
            decision = levels[f'LeaderSkill:{skill}:1']
            self.assertEqual(decision['mechanismId'], '51b5f1c0c7e1fab95f77e28e')
            self.assertEqual(decision['status'], 'conditional')
        t['LeaderSkillEffect'][-1]['_effectExecuteLimitCount'] = 2
        self.assertEqual(self.project()['LeaderSkill:99002:1']['status'], 'blocked')

    def test_band_branches_need_a_reviewed_build_matching_targets_and_a_safe_bound(self):
        t = self.tables
        effects = duplicate_live_skill(t, 99002, 3200)
        for group, positive in [(99003, False), (99004, True)]:
            t['SkillCondition'].append(dict(_id=group, _conditionType=3001, _conditionValues=[],
                                            _isPositive=positive, _conditionTargetIDs=[3]))
            t['SkillConditionSet'].append(dict(_id=group, _group=group, _conditionIds=[group]))
        for row in effects:
            row['_skillConditionGroup'] = 99003
            t['LiveSkillEffect'].append(dict(row, _id=row['_id'] + 100, _effectValue=6300,
                                             _skillConditionGroup=99004))
        def decision(version='global-1.4.0-132'):
            return project_skill_semantics(t, 'test', client_version=version)['levels']['LiveSkill:99002:1']
        self.assertEqual(decision()['status'], 'conditional')
        self.assertEqual(decision('global-1.3.1-1')['status'], 'blocked')
        for field, value in [('_conditionValues', [25]), ('_conditionTargetIDs', [4]),
                             ('_conditionTargetIDs', [3, 3]), ('_isPositive', False)]:
            condition = t['SkillCondition'][-1]
            with self.subTest(field=field, value=value):
                previous, condition[field] = condition[field], value
                self.assertEqual(decision()['status'], 'blocked')
                condition[field] = previous
        effects[0]['_effectValue'] = 7000
        self.assertEqual(decision()['status'], 'blocked')

    def test_unknowns_group_by_mechanism_only_on_affected_levels_and_public_cards(self):
        for identifier in (99001, 99002, 99003):
            rows = duplicate_live_skill(self.tables, identifier, 1234)
            rows[-1]['_skillEffectType'] = 98765
        self.tables['MemberCard'].pop()  # withhold the last card before compilation
        levels = self.project()
        self.assertNotIn('LiveSkill:99003:5', levels)
        self.assertEqual(levels['LiveSkill:99001:4']['status'], 'conditional')
        blocked = levels['LiveSkill:99001:5']
        self.assertEqual(blocked['status'], 'blocked')
        self.assertIn('unknown_operator:98765', blocked['unresolved'])
        catalog = {'release': {'id': self.rules['sourceReleaseId']},
                   'memberCards': [{'id': f'member-card-{i}'} for i in (99001, 99002, 1)],
                   'supportCards': [{'id': 'support-card-1'}]}
        diag = scoring_compatibility(self.rules, catalog)
        self.assertEqual(diag['status'], 'partial')
        self.assertEqual(diag['leaderChecks'], 15)
        group, = diag['pendingMechanisms']
        self.assertEqual(group['mechanismId'], blocked['mechanismId'])
        self.assertEqual([(x['sourceCardId'], x['level']) for x in group['affected']],
                         [('member-card-99001', 5), ('member-card-99002', 5)])
        self.assertEqual(list(review_changes(self.rules)), [group['mechanismId']])

    def test_known_operations_in_a_novel_program_still_require_review(self):
        rows = duplicate_live_skill(self.tables, 99001, 8300)
        rows[-1]['_effectExecuteLimitCount'] = 2
        changed = self.project()['LiveSkill:99001:5']
        self.assertEqual(changed['operations'], ['score.rate'])
        self.assertEqual(changed['unresolved'], [])
        self.assertEqual(changed['reasonCodes'], ['new_combination_review'])
        rows[-1]['_newTiming'] = 1
        unmapped = self.project()['LiveSkill:99001:5']
        self.assertIn('unmapped_effect_field:_newTiming', unmapped['reasonCodes'])
        self.assertNotEqual(unmapped['mechanismId'], changed['mechanismId'])

    def test_unsupported_mission_is_not_a_parameter_substitution(self):
        card = self.tables['MemberCard'][0]
        row = next(e for e in self.tables['LeaderSkillEffect'] if e['_leaderSkillID'] == card['_leaderSkillID'])
        row.update(_skillEffectType=1503, _skillCumulativeConditionID=0, _skillTargetIDs=[51])
        target = next(r for r in self.tables['SkillTarget'] if r['_id'] == 51)
        target['_gekisouMissionType'] = 4
        self.rules['skillSemantics'] = project_skill_semantics(
            self.tables, self.rules['sourceReleaseId'], client_version='global-1.1.0-86')
        catalog = dict(release=dict(id=self.rules['sourceReleaseId']),
                       memberCards=[dict(id='member-card-1')], supportCards=[dict(id='support-card-1')])
        group, = scoring_compatibility(self.rules, catalog)['pendingMechanisms']
        self.assertIn('unknown_target_mission:4', group['reasonCodes'])
        self.assertNotEqual(group['mechanismId'], 'c739b79c2d32f3fab6c94533')

    def test_full_and_light_binding_use_the_same_version_scoped_identity(self):
        card = self.tables['MemberCard'][0]
        row = next(e for e in self.tables['LeaderSkillEffect'] if e['_leaderSkillID'] == card['_leaderSkillID'])
        row.update(_skillEffectType=1503, _skillCumulativeConditionID=0, _skillTargetIDs=[51])
        key = f"LeaderSkill:{row['_leaderSkillID']}:{row['_level']}"
        with tempfile.TemporaryDirectory() as name:
            root = Path(name)
            for table, data in self.tables.items():
                (root / f'Master{table}.json').write_text(json.dumps({'_allData': data}))
            source = dict(masterRoot='.', manifest='manifest.json', contentReleaseId='fixture', region='global')
            manifest = dict(contentRelease=dict(id='fixture', region='global', channel='production'),
                            clientBuild=dict(versionName='1.1.0', versionCode=86))
            (root / 'manifest.json').write_text(json.dumps(manifest))
            rules = bind_source_scoring_rules(root, source)
            self.assertEqual(rules['skillSemantics']['sourceReleaseId'], 'fixture')
            level = rules['skillSemantics']['levels'][key]
            self.assertEqual(level['status'], 'conditional')
            self.assertTrue(level['identityWithoutCondition'])
            catalog = dict(release=dict(id='fixture'), memberCards=[dict(id='member-card-1')],
                           supportCards=[dict(id='support-card-1')])
            self.assertEqual(scoring_compatibility(rules, catalog)['status'], 'compatible')
            manifest['clientBuild']['versionCode'] = 87
            (root / 'manifest.json').write_text(json.dumps(manifest))
            unverified = bind_source_scoring_rules(root, source)
            level = unverified['skillSemantics']['levels'][key]
            self.assertNotIn('identityWithoutCondition', level)
            self.assertIn('leader_cumulative_required', level['reasonCodes'])
            self.assertEqual(scoring_compatibility(unverified, catalog)['status'], 'partial')
