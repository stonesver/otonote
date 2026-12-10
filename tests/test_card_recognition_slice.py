import gzip
import hashlib
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from tools.card_recognition import ALGORITHM, read_index, slice_index
from tools.content_publication import write


def recognition_fixture(root, cards):
    blob, records = bytearray(), []
    for n, (identity, asset) in enumerate(cards, 1):
        kind = identity.split('-')[0]
        records.append(
            dict(
                id=identity,
                kind=kind,
                assetId=asset,
                count=4,
                descriptorOffset=len(blob),
                pointOffset=len(blob) + 128,
            )
        )
        blob.extend(bytes([n]) * 128 + bytes([255 - n]) * 32)
    packed = gzip.compress(blob, mtime=0)
    write(
        root / 'card-recognition.json',
        dict(
            schemaVersion=1,
            algorithm=ALGORITHM,
            region='global',
            sourceReleaseId='fixture',
            cards=records,
            featuresPath='recognition/features.bin.gz',
            featuresSha256=hashlib.sha256(packed).hexdigest(),
            compressedBytes=len(packed),
            decodedBytes=len(blob),
            missing=[dict(id='support-card-5', assetId='missing')],
        ),
    )
    (root / 'features.bin.gz').write_bytes(packed)
    return bytes(blob)


class SliceTests(unittest.TestCase):
    def test_copy_noncontiguous_ranges_with_only_stdlib(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            blob = recognition_fixture(root, [(f'member-card-{i}', str(i)) for i in (1, 2, 3)])
            target = root / 'out'
            subprocess.run(
                [
                    sys.executable,
                    '-S',
                    '-c',
                    'from tools.card_recognition import slice_index; import sys; '
                    "slice_index(sys.argv[1], {'member-card-1','member-card-3'}, sys.argv[2]); "
                    "assert not {'cv2','numpy'} & sys.modules.keys()",
                    str(root),
                    str(target),
                ],
                check=True,
            )
            index, packed = read_index(target, 'global', 'fixture')
            self.assertEqual(index['missing'], [])
            self.assertEqual(gzip.decompress(packed), blob[:160] + blob[320:])
            self.assertEqual(
                [(r['descriptorOffset'], r['pointOffset']) for r in index['cards']], [(0, 128), (160, 288)]
            )
            self.assertEqual(slice_index(root, set(), target)['decodedBytes'], 0)
