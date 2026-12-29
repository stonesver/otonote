"""Hand off signed package bytes between the unprivileged producer and its host."""
from __future__ import annotations

import json
import os
from pathlib import Path
import re

from tools.r2_state import canonical, digest, hash_file


def strong_etag(value):
    return isinstance(value, str) and re.fullmatch(r'"[!#-~]{1,256}"', value) is not None


def client_identity(region, source):
    return digest(canonical([region, source]))


def cached_client(region: str, source: dict) -> tuple[Path, str, str] | None:
    """Match a fresh source observation. Intake still verifies the actual package."""
    root = os.environ.get('OURNOTES_RETRY_DIR')
    if not root:
        return None
    directory = Path(root) / 'client'
    try:
        info = json.loads((directory / 'input.json').read_bytes())
        path = directory / 'package'
        if (isinstance(info, dict) and info.get('sourceSha256') == client_identity(region, source)
                and strong_etag(info.get('etag')) and not path.is_symlink()
                and hash_file(path) == (info.get('sha256'), info.get('size'))):
            return path, info['etag'], info['sha256']
    except (OSError, ValueError):
        return None
    return None


def remember_client(region: str, source: dict, path: Path, etag: str, *, sha=None) -> None:
    """Only called after package, version and signature checks. No decoder state."""
    root = os.environ.get('OURNOTES_RETRY_DIR')
    if not root or not strong_etag(etag):
        return
    directory = Path(root) / 'signed'
    try:
        directory.mkdir(mode=0o700)
        os.link(path, directory / 'package')
        info = dict(sourceSha256=client_identity(region, source), etag=etag, sha256=sha or hash_file(path)[0])
        (directory / 'input.json').write_bytes(canonical(info))
    except OSError:
        # Optional on the success path. A partial pair cannot be sealed by the host.
        return
