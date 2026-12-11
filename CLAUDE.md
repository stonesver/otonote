# Claude Code Guidance

Read and follow [AGENTS.md](AGENTS.md) as the authoritative repository guidance before making any changes.

## Critical branch guardrail

- `main` is the production deployment branch: merging to `main` and passing `Public source checks` automatically triggers production static-site deployment.
- Always branch routine work from `origin/staging` (or `origin/main` only before `origin/staging` exists) on a task branch, and open Pull Requests targeting `staging` (`gh pr create --base staging`), never `main`.
- Never push directly to `main` or open routine PRs targeting `main`. Only explicitly user-approved `staging -> main` batch releases (regular merge commit) or `hotfix/* -> main` emergency fixes (merged back to `staging` afterward) may target `main`.
