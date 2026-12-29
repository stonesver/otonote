"""Digest-checked reusable conversion outputs; recipes change on encoder changes."""
import errno
import hashlib
import os
from pathlib import Path
import re
import shutil
import tempfile
import zipfile
from functools import lru_cache

from tools.global_remote_sync import file_hash, read_json, write_json

MAX_RETRY_BYTES = 1024**3


@lru_cache(maxsize=None)
def image_recipe(recipe):
    """Do not reuse an encoding made by a different Pillow/libwebp build."""
    from PIL import __version__, features
    return f'{recipe}-pillow{__version__}-webp{features.version("webp")}'


def _key(source_sha, recipe):
    return hashlib.sha256((recipe + ':' + source_sha).encode()).hexdigest()


def directory(source_sha, recipe):
    root = Path(os.environ.get('OURNOTES_CONVERSION_CACHE', str(Path(__file__).resolve().parents[1] / 'output/global-update-workflow/conversions')))
    key = _key(source_sha, recipe)
    return root / key[:2] / key


def _checked_content(root, expected=None):
    receipt, blob = root / 'receipt.json', root / 'content'
    if expected is None and (root.is_symlink() or receipt.is_symlink() or blob.is_symlink()
                            or not receipt.is_file() or receipt.stat().st_size > 4096):
        raise ValueError('invalid conversion cache entry')
    record = read_json(receipt)
    if not isinstance(record, dict):
        raise ValueError('invalid conversion cache receipt')
    source_sha, recipe = record.get('sourceSha256'), record.get('recipe')
    if expected is None:
        # At the archive boundary there is no caller-supplied recipe or source.
        if (set(record) != {'sourceSha256', 'recipe', 'sha256'}
                or not isinstance(source_sha, str) or not re.fullmatch('[a-f0-9]{64}', source_sha)
                or not isinstance(recipe, str) or not recipe or root.name != _key(source_sha, recipe)):
            raise ValueError('invalid conversion retry binding')
    elif expected != (source_sha, recipe):
        raise ValueError('conversion cache integrity mismatch')
    if not blob.is_file() or file_hash(blob) != record.get('sha256'):
        raise ValueError('conversion cache integrity mismatch')
    return blob


def restore(source_sha, recipe, target):
    root = directory(source_sha, recipe)
    if (root / 'receipt.json').exists():
        blob = _checked_content(root, (source_sha, recipe))
    elif retry := os.environ.get('OURNOTES_RETRY_DIR'):
        try:
            blob = _checked_content(Path(retry) / 'conversions' / root.name, (source_sha, recipe))
        except (OSError, ValueError):
            return False
    else:
        return False
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(blob, target)
    return True


def save(source_sha, recipe, source):
    root = directory(source_sha, recipe)
    if (root / 'receipt.json').exists(): return
    root.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.conversion-', dir=root.parent) as folder:
        stage = Path(folder) / 'entry'; stage.mkdir()
        shutil.copyfile(source, stage / 'content')
        write_json(stage / 'receipt.json', {'sourceSha256': source_sha, 'recipe': recipe, 'sha256': file_hash(stage / 'content')})
        try:
            stage.rename(root)
        except OSError as exc:
            # Identical source images can be converted concurrently. The first
            # completed entry wins only when its bytes match this conversion.
            if exc.errno not in (errno.EEXIST, errno.ENOTEMPTY):
                raise
            existing = read_json(root / 'receipt.json')
            expected = read_json(stage / 'receipt.json')
            if existing != expected or file_hash(root / 'content') != expected['sha256']:
                raise ValueError('conversion cache concurrent output mismatch') from exc
            return
        if retry := os.environ.get('OURNOTES_RETRY_DIR'):
            # Only capture new, committed pairs. Interrupted links stay in stage.
            dest = Path(retry) / 'conversions' / root.name
            if dest.exists():
                return
            try:
                dest.parent.mkdir(parents=True, exist_ok=True)
                stage.mkdir()
                os.link(root / 'content', stage / 'content')
                os.link(root / 'receipt.json', stage / 'receipt.json')
                stage.rename(dest)
            except OSError:
                # The primary cache is already committed. Retry capture is optional.
                return


def pack_retry(directory: Path, archive: Path) -> int:
    if not directory.exists():
        return 0
    if directory.is_symlink():
        raise ValueError('linked conversion retry directory')
    count = total = 0
    with zipfile.ZipFile(archive, 'w') as bundle:
        for entry in sorted(directory.iterdir()):
            _checked_content(entry)
            for name in ('receipt.json', 'content'):
                member = zipfile.ZipInfo(entry.name + '/' + name)
                total += (entry / name).stat().st_size
                if total > MAX_RETRY_BYTES:
                    raise ValueError('conversion retry bundle too large')
                with (entry / name).open('rb') as source, bundle.open(member, 'w') as output:
                    shutil.copyfileobj(source, output)
            count += 1
    if archive.stat().st_size > MAX_RETRY_BYTES:
        raise ValueError('conversion retry bundle too large')
    return count


def unpack_retry(archive: Path, directory: Path) -> int:
    if archive.stat().st_size > MAX_RETRY_BYTES:
        raise ValueError('conversion retry bundle too large')
    directory.mkdir()
    try:
        with zipfile.ZipFile(archive) as bundle:
            members = bundle.infolist()
            if not members or sum(m.file_size for m in members) > MAX_RETRY_BYTES:
                raise ValueError('invalid conversion retry bundle size')
            for receipt, blob in zip(members[::2], members[1::2], strict=True):
                key = receipt.filename.partition('/')[0]
                if (not re.fullmatch('[a-f0-9]{64}', key) or receipt.filename != key + '/receipt.json'
                        or blob.filename != key + '/content' or receipt.compress_type or blob.compress_type):
                    raise ValueError('invalid conversion retry member')
                entry = directory / key
                entry.mkdir()
                for member, name in ((receipt, 'receipt.json'), (blob, 'content')):
                    with bundle.open(member) as source, (entry / name).open('xb') as output:
                        shutil.copyfileobj(source, output)
                _checked_content(entry)
            return len(members) // 2
    except (zipfile.BadZipFile, RuntimeError):
        raise ValueError('damaged conversion retry bundle') from None
