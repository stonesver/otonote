"""Offline runner contract fixtures, never client behavior evidence."""
import base64
import copy
import json
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from tools import arena_replay as replay
from tools.r2_content import canonical, digest


class ArenaReplayTests(unittest.TestCase):
    def setUp(self):
        from tests.test_arena_content import ArenaContentTests
        fixture = ArenaContentTests()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        root = fixture.root
        fixture.tables['MasterArenaLeague'].append(dict(_id=8, _bandId=3, _startAt=''))
        fixture.tables['MasterArenaRank'].append(dict(_id=2, _bandId=2, _rank=2, _division=1, _lp=25))
        fixture.seal()
        review = fixture.review
        del review['rewardGroups']
        old = 'global-prod-remote-1-0-' + '1'*32 + '-c' + 'a'*12
        new = 'global-prod-remote-2-0-' + '2'*32 + '-c' + 'b'*12
        review.update(masterVersion='2'*32, sourceReleaseId=old.replace('1'*32, '2'*32),
                      renewedFrom=old, dailyReward=dict(limit=3, resetTime='04:00'))
        files = {name+'.json': base64.b64encode((root/(name+'.json')).read_bytes()).decode()
                 for name in review['tables']}
        raw = canonical(dict(review=review, files=files))
        self.args = SimpleNamespace(target=root/'target', apksig=root/'jar', bundle=root/'bundle',
            bundle_sha256=digest(raw), prior_apk=root/'old', candidate_apk=root/'new',
            output=root/'comparison', runner=root/'runner')
        self.args.target.write_bytes(canonical(dict(priorReleaseId=old, contentReleaseId=new,
                                                    manifestSha256='3'*64)))
        self.args.bundle.write_bytes(raw)
        hashes = {self.args.apksig: replay.APKSIG_SHA256, self.args.prior_apk: 'a'*64,
                  self.args.candidate_apk: 'b'*64}
        for name, opts in [('file_hash', dict(side_effect=hashes.__getitem__)),
                           ('inspect_apk', dict(return_value=dict(versionName='1.0', versionCode=1,
                                                    packageName='com.bilibili.sirius.official'))),
                           ('verify_apk_signature', {})]:
            mock = patch.object(replay, name, **opts)
            mock.start()
            self.addCleanup(mock.stop)

    def test_preparation_checks_both_packages_without_claiming_native_execution(self):
        self.args.runner = None
        result = replay.replay(self.args)
        self.assertEqual(result['status'], 'blocked')
        self.assertEqual(replay.verify_apk_signature.call_count, 2)
        suite = json.loads((self.args.output/'probes.json').read_bytes())
        self.assertEqual([x['points'] for x in suite['ranks']], [0, 1, 24, 25, 26])
        self.assertEqual(len(suite['rewards']), 24)
        self.assertEqual([x['utcSecond'] for x in suite['rewards'][:3]],
                         [1793213999, 1793214000, 1793214001])
        self.assertFalse((self.args.output/'differences.json').exists())

    def test_swapped_package_is_rejected(self):
        self.args.prior_apk = self.args.candidate_apk
        with self.assertRaisesRegex(ValueError, 'APK does not match'):
            replay.replay(self.args)

    def test_stale_or_incomplete_native_observations_are_rejected(self):
        binding = {'apkSha256': 'a'*64}
        groups = dict(conditions=[{}], basePoints=[{}])
        run = dict(status='passed', binding=binding, results=dict(conditions=[[1,2,3,1,2,3]], basePoints=[10]))
        for key, bad in [('binding', {}), ('status', 'partial'), ('results', {}),
                         ('results', dict(run['results'], basePoints=[])),
                         ('results', dict(run['results'], basePoints=[True])),
                         ('results', dict(run['results'], conditions=[None]))]:
            with self.subTest(key=key, bad=bad), self.assertRaises(ValueError):
                replay.check_run({**run, key:bad}, binding, groups)

    def test_two_versions_use_identical_inputs_and_pin_candidate_manifest(self):
        for change in (False, True):
            requests = []
            def execute(cmd, *, input, **options):
                request = json.loads(input)
                requests.append(request)
                values = dict(conditions=[1,1,99,1,2,3], ranks=[1,1,0], basePoints=10, rewards=[3,0])
                rows = {k:[values[k]]*len(cases) for k, cases in request['probes'].items()}
                if change and len(requests) == 2:
                    rows['basePoints'][1] = -4
                return SimpleNamespace(stdout=canonical(dict(status='passed', binding=request['binding'], results=rows)))
            args = copy.copy(self.args)
            args.output = args.output.with_name('result-'+str(change))
            with patch.object(replay.subprocess, 'run', side_effect=execute):
                result = replay.replay(args)
            self.assertEqual(requests[0]['probes'], requests[1]['probes'])
            self.assertNotIn('manifestSha256', requests[0]['binding'])
            self.assertEqual(requests[1]['binding']['manifestSha256'], '3'*64)
            self.assertEqual(result['status'], 'changed' if change else 'matched')
            diffs = json.loads((args.output/'differences.json').read_bytes())
            self.assertEqual(diffs['basePoints'], [1] if change else [])
