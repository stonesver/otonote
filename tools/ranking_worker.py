"""Run scheduled jobs in the same process as live reads. No network control API."""
import argparse
import os
from pathlib import Path
import socket
import socketserver
import threading

from tools import arena_live, collect_arena_rankings, collect_player_rankings
from tools.global_game_config import GLOBAL_SERVERS
from tools.ranking_sessions import RankingSessions

SOCKET = '/tmp/ranking-jobs.sock'
JOBS = ('event', 'finalize', 'arena', 'population')
CONTENT_BASE = 'https://ournotes.stonebg.cn'


def dispatch(sessions, job, server):
    if server not in GLOBAL_SERVERS or job not in JOBS:
        raise ValueError('unknown_ranking_job')
    state = '/state' if server == 'global-hmt' else '/state/' + server
    args = ['--server', server, '--state-dir', state, '--root', '/data/observations',
            '--lock-dir', '/lock', '--sdk-resources', '/run/ranking-sdk/resources.xml']
    if job in ('event', 'finalize'):
        mode = 'finalize' if job == 'finalize' else 'capture'
        return collect_player_rankings.main(args + ['--mode', mode, '--event', 'auto',
                                            '--content-base', CONTENT_BASE], sessions=sessions)
    return collect_arena_rankings.main(args + (['--population'] if job == 'population' else []),
                                       sessions=sessions)


class JobHandler(socketserver.StreamRequestHandler):
    def handle(self):
        self.request.settimeout(5)
        try:
            job, server = self.rfile.readline(64).decode('ascii').strip().split()
            code = dispatch(self.server.sessions, job, server)
        except Exception:
            # Never serialize a traceback, the job's input, or an upstream response.
            print('Ranking job failed before completion.', flush=True)
            code = 2
        self.wfile.write(b'ok\n' if code == 0 else b'failed\n')


def submit(job, server, path=SOCKET):
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(1080 if job == 'population' else 185)
        client.connect(path)
        client.sendall(f'{job} {server}\n'.encode('ascii'))
        with client.makefile('rb') as reply:
            return 0 if reply.readline(16) == b'ok\n' else 2


def serve():
    sessions = RankingSessions()
    reader = arena_live.CaptureRange(content_base=CONTENT_BASE,
        sdk_resources=Path('/run/ranking-sdk/resources.xml'),
        state_dir='/state', lock_dir='/lock', credentials='/run/ranking-credentials', sessions=sessions)
    # The control socket lives only in this container's private tmpfs.
    with socketserver.UnixStreamServer(SOCKET, JobHandler) as jobs, \
            arena_live.Gateway(('127.0.0.1', 18766), arena_live.Handler) as live:
        os.chmod(SOCKET, 0o600)
        jobs.sessions = sessions
        live.queries = arena_live.ArenaLiveQueries(reader)
        threading.Thread(target=live.serve_forever, daemon=True).start()
        try:
            jobs.serve_forever()
        finally:
            live.shutdown()
            sessions.clear()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('serve')
    job = commands.add_parser('run')
    job.add_argument('job', choices=JOBS)
    job.add_argument('--server', choices=GLOBAL_SERVERS, required=True)
    args = parser.parse_args()
    if args.command == 'serve':
        serve()
    else:
        raise SystemExit(submit(args.job, args.server))
