# Repository guidance

For structural codebase exploration, use the installed `codebase-memory` skill.

## Branch and release workflow

`main` is the production deployment branch: pushes to `main` passing `Public source checks` automatically deploy the static site via `.github/workflows/static-site.yml`, and scheduled or content-pipeline runs deploy the latest green `main` commit. GitHub's default branch stays `main`.

- Branch all routine feature, bugfix, refactor, and documentation work from `origin/staging` (falling back to `origin/main` only if `origin/staging` does not exist yet) on a task-specific branch (for example `feat/<topic>`, `fix/<topic>`, `chore/<topic>`, or `codex/<topic>`), and open Pull Requests targeting **`staging`** (`gh pr create --base staging`), NOT `main`.
- Never push directly to `main`, merge directly into `main`, or target `main` in a routine PR.
- Only two PR flows may target `main`, and only with explicit user approval:
  1. **Batch release**: PR from `staging` to `main`, merged with a regular merge commit (not squash) so commit ancestry stays shared.
  2. **Emergency hotfix**: PR from `hotfix/<topic>` (branched off `origin/main`) to `main`; immediately merge `origin/main` back into `staging` afterward so `staging` does not drift.
- See [the development and release runbook](docs/runbooks/development.md) for the full release-train and local hook setup.

Before changing documentation, read [the documentation policy](docs/governance/documentation.md)
and use [the document index](docs/README.md) to find the authoritative page.

For frontend UI layout, tokens, typography, and icon/game-asset usage rules,
follow [the frontend design system](docs/reference/frontend-design-system.md).

- Update current explanations and runbooks with the code they describe. Ordinary
  changes do not need a new design, completion report, handoff, or release note.
- Keep unfinished work in `docs/BACKLOG.md`; remove resolved entries. Git and PRs
  retain change history. Do not create a parallel history archive.
- Public prose describes this project's requirements and behavior. Do not include
  competitor-site research, names, URLs, screenshots, or comparisons. Preserve
  required third-party attribution, licenses, and technical protocol sources.
- Keep real environment details, credentials, raw logs and private evidence outside
  the repository. Do not copy them into issues, PR descriptions or build artifacts.
- Documentation cleanup does not authorize deleting configuration, examples,
  deployment scripts, service definitions, runtime data or test fixtures. Check
  references and purpose before removing an attachment; keep uncertain files.
- Run `python3 -m tools.docs_status` and the relevant documentation tests before
  completing a documentation change. Report unverified behavior separately.
