"""Evict exact public URLs from one Cloudflare zone."""
import json
import os
import re
import sys
from urllib.parse import urlsplit
from urllib.request import Request, build_opener

from backend.admin.transport import NoRedirect


def purge_files(paths, *, send=None):
    # Accept paths only. Never forward arbitrary purge options to Cloudflare.
    if not isinstance(paths, (tuple, list)) or not paths:
        raise ValueError('exact purge requires a non-empty list of public paths')
    for path in paths:
        if (not isinstance(path, str) or not path.startswith('/content/releases/')
                or not re.fullmatch(r'/[A-Za-z0-9_./()-]+', path)
                or any(not part or part.startswith('.') for part in path[1:].split('/'))):
            raise ValueError('invalid exact public path')
    token, zone = os.environ.get('CF_PURGE_API_TOKEN'), os.environ.get('CF_ZONE_ID')
    if not token or not zone:
        print('Exact cache purge skipped: CF_PURGE_API_TOKEN or CF_ZONE_ID is not configured.', file=sys.stderr)
        return
    if not re.fullmatch(r'[a-fA-F0-9]{32}', zone):
        raise ValueError('invalid CF_ZONE_ID')
    origin = os.environ.get('CF_PUBLIC_ORIGIN') or 'https://ournotes.stonebg.cn'
    parsed = urlsplit(origin)
    if (parsed.scheme != 'https' or not parsed.hostname or parsed.username is not None
            or parsed.path not in ('', '/') or parsed.query or parsed.fragment):
        raise ValueError('CF_PUBLIC_ORIGIN must be an HTTPS origin')
    urls = [origin.rstrip('/') + path for path in paths]
    send = send or build_opener(NoRedirect()).open
    for start in range(0, len(urls), 30):
        request = Request(f'https://api.cloudflare.com/client/v4/zones/{zone}/purge_cache',
                          data=json.dumps({'files': urls[start:start + 30]}).encode(),
                          headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
        with send(request, timeout=30) as response:
            if response.status != 200 or json.load(response).get('success') is not True:
                raise RuntimeError('Cloudflare exact cache purge failed')
