import json
import tempfile
import unittest
from pathlib import Path

from tools.r2_content import canonical, digest
from tools.scoring_content import TRIAL_FIELDS
from tools.trial_supplement import prepare


class TrialSupplementTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = root = Path(tmp.name)
        event = dict(_id=2, _eventType=2, _liveEventPointGroup=1, _liveEventRewardGroup=1, _eventItemId=1)
        songs = [dict(_eventId=i, _id=i, _liveMusicId=i) for i in (1, 2)]
        hashes = {}
        rows = {name: [dict(dict.fromkeys(fields, 1), _eventId=i) for i in (1, 2)]
                for name, fields in TRIAL_FIELDS.items()}
        for name, data in dict(rows, Event=[event], TryMusic=songs).items():
            raw = canonical({'_allData': data})
            (root / f'Master{name}.json').write_bytes(raw)
            if name not in rows:
                hashes['Master' + name] = digest(raw)
        tables = dict(Event=[event], LiveMusic=[], LiveMusicScore=[], LiveEventReward=[],
                      LiveEventPoint=[], LiveScoreRank=[], EventEffect=[], TryMusic=songs)
        files = {}
        for key, value in {
            'projection/catalog.json': dict(musicTracks=[{'masterId': 2}], musicCharts=[], memberCards=[], supportCards=[]),
            'projection/game-modes.json': {'events': {'records': [{'id': 2, 'eventType': 2}]}},
            'supplemental/formal-scoring-rules.json': dict(masterSha256=hashes, tables=tables),
        }.items():
            path = Path(key).name
            raw = canonical(value)
            (root / path).write_bytes(raw)
            files[key] = dict(path=path, sha256=digest(raw))
        manifest = dict(region='global', releaseRecord=dict(masterVersion='v'), locales={'zh-CN': dict(files=files)})
        (root / 'manifest.json').write_bytes(canonical(manifest))

    def test_only_requested_trial_is_included(self):
        bundle = prepare(self.root, self.root, 'v', 2)
        self.assertEqual(set(bundle['trialTables']), set(TRIAL_FIELDS))
        for rows in [bundle['songs'], *bundle['trialTables'].values()]:
            self.assertEqual([r['_eventId'] for r in rows], [2])

    def test_version_and_input_mismatches_abort(self):
        with self.assertRaisesRegex(ValueError, 'version'):
            prepare(self.root, self.root, 'other', 2)
        (self.root / 'MasterTryMusic.json').write_text('{}')
        with self.assertRaisesRegex(ValueError, 'MasterTryMusic'):
            prepare(self.root, self.root, 'v', 2)

    def test_incomplete_supplement_is_rejected(self):
        (self.root / 'MasterTryMission.json').write_text(json.dumps({'_allData': []}))
        with self.assertRaisesRegex(ValueError, 'complete event'):
            prepare(self.root, self.root, 'v', 2)
