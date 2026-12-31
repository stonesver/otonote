"""A real, isolated control directory for synthetic SDK tests."""
import tempfile

from tools.login_guard import LoginGuard


def login_guard(test):
    directory = tempfile.TemporaryDirectory()
    test.addCleanup(directory.cleanup)
    guard = LoginGuard(directory.name)
    guard.command('init')
    guard.command('resume')
    return guard
