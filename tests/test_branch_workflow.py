from __future__ import annotations

import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
PRE_PUSH_HOOK = REPO_ROOT / ".githooks/pre-push"
PR_TARGET_WORKFLOW = REPO_ROOT / ".github/workflows/pr-target-guard.yml"


def extract_guard_script(workflow_path: Path) -> str:
    """Extract the `run: |` bash block from the PR target guard workflow."""
    lines = workflow_path.read_text(encoding="utf-8").splitlines()
    for index, line in enumerate(lines):
        if line.strip() == "run: |":
            body: list[str] = []
            base_indent: int | None = None
            for raw in lines[index + 1 :]:
                if not raw.strip():
                    body.append("")
                    continue
                indent = len(raw) - len(raw.lstrip(" "))
                if base_indent is None:
                    base_indent = indent
                if indent < base_indent:
                    break
                body.append(raw[base_indent:])
            return "\n".join(body) + "\n"
    raise AssertionError("run: | block not found in pr-target-guard.yml")


class PrePushHookTests(unittest.TestCase):
    def run_hook(self, push_lines: str, *, allow_main: str | None = None) -> subprocess.CompletedProcess[str]:
        env = os.environ.copy()
        env.pop("ALLOW_MAIN_PUSH", None)
        if allow_main is not None:
            env["ALLOW_MAIN_PUSH"] = allow_main
        return subprocess.run(
            [str(PRE_PUSH_HOOK), "origin", "https://example.invalid/repo.git"],
            input=push_lines,
            text=True,
            capture_output=True,
            env=env,
            check=False,
        )

    def test_hook_is_executable(self) -> None:
        mode = PRE_PUSH_HOOK.stat().st_mode
        self.assertTrue(mode & stat.S_IXUSR, ".githooks/pre-push must be executable")

    def test_blocks_direct_push_to_main(self) -> None:
        result = self.run_hook("refs/heads/main aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa refs/heads/main bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("staging", result.stderr)
        self.assertIn("ALLOW_MAIN_PUSH=1", result.stderr)

    def test_blocks_multi_ref_push_when_main_is_included(self) -> None:
        payload = (
            "refs/heads/staging aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa refs/heads/staging bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n"
            "refs/heads/main aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa refs/heads/main bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n"
        )
        result = self.run_hook(payload)
        self.assertNotEqual(result.returncode, 0)

    def test_allows_staging_feature_branches_and_empty_stdin(self) -> None:
        for payload in (
            "",
            "refs/heads/staging aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa refs/heads/staging bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n",
            "refs/heads/feat/demo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa refs/heads/feat/demo 0000000000000000000000000000000000000000\n",
        ):
            with self.subTest(payload=payload):
                result = self.run_hook(payload)
                self.assertEqual(result.returncode, 0, result.stderr)

    def test_allows_main_push_only_with_explicit_override(self) -> None:
        result = self.run_hook(
            "refs/heads/main aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa refs/heads/main bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n",
            allow_main="1",
        )
        self.assertEqual(result.returncode, 0, result.stderr)


class PrTargetGuardWorkflowTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.script = extract_guard_script(PR_TARGET_WORKFLOW)

    def run_guard(
        self,
        *,
        base_ref: str,
        head_ref: str,
        head_repo: str = "stonesver/otonote",
        base_repo: str = "stonesver/otonote",
        pr_number: str = "999",
    ) -> tuple[subprocess.CompletedProcess[str], str]:
        with tempfile.TemporaryDirectory() as tmp:
            summary = Path(tmp) / "step_summary.md"
            env = os.environ.copy()
            env.update(
                {
                    "BASE_REF": base_ref,
                    "HEAD_REF": head_ref,
                    "HEAD_REPO": head_repo,
                    "BASE_REPO": base_repo,
                    "PR_NUMBER": pr_number,
                    "GITHUB_STEP_SUMMARY": str(summary),
                }
            )
            result = subprocess.run(
                ["bash", "-c", self.script],
                text=True,
                capture_output=True,
                env=env,
                check=False,
            )
            summary_text = summary.read_text(encoding="utf-8") if summary.exists() else ""
            return result, summary_text

    def test_allows_routine_branches_targeting_staging(self) -> None:
        for head_ref in ("feat/demo", "fix/bug", "codex/task", "chore/cleanup"):
            with self.subTest(head_ref=head_ref):
                result, _ = self.run_guard(base_ref="staging", head_ref=head_ref)
                self.assertEqual(result.returncode, 0, result.stderr + result.stdout)

    def test_blocks_routine_branches_targeting_main(self) -> None:
        for head_ref in ("feat/demo", "codex/demo", "chore/setup"):
            with self.subTest(head_ref=head_ref):
                result, summary = self.run_guard(base_ref="main", head_ref=head_ref)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("::error::", result.stdout)
                self.assertIn("gh pr edit 999 --base staging", result.stdout)
                self.assertIn("PR target branch blocked", summary)

    def test_allows_same_repo_release_and_hotfix_targeting_main(self) -> None:
        for head_ref in ("staging", "release/2026-12-10", "hotfix/urgent-fix"):
            with self.subTest(head_ref=head_ref):
                result, _ = self.run_guard(base_ref="main", head_ref=head_ref)
                self.assertEqual(result.returncode, 0, result.stderr + result.stdout)

    def test_blocks_fork_prs_targeting_main_even_with_release_branch_names(self) -> None:
        for head_ref in ("staging", "release/2026-12-10", "hotfix/urgent-fix"):
            with self.subTest(head_ref=head_ref):
                result, _ = self.run_guard(
                    base_ref="main",
                    head_ref=head_ref,
                    head_repo="fork/otonote",
                    base_repo="stonesver/otonote",
                )
                self.assertNotEqual(result.returncode, 0)


if __name__ == "__main__":
    unittest.main()
