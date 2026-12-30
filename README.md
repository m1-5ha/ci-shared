# ci-shared

Reusable GitHub Actions workflows shared by several repositories.

## dependabot-review.yml

Claude reviews each Dependabot PR after the calling repo's own checks pass,
rates the risk, labels and comments the PR, and squash-merges it when it is
approved, not high risk and inside the auto-merge scope (patch and minor;
docker up to `docker-merge`; GitHub Actions at any version when only the
calling workflow changed). The full contract and the caller snippet are in the
header of [`.github/workflows/dependabot-review.yml`](.github/workflows/dependabot-review.yml).

Each calling repo needs two Dependabot secrets: `CLAUDE_CODE_OAUTH_TOKEN` (or
`ANTHROPIC_API_KEY`) and `DEPENDABOT_MERGE_TOKEN`.

## spec-check.yml

Fails a PR that changes behaviour files (the caller's `.claude/factory/spec-paths.txt`)
without an OpenSpec change, unless a commit says `Spec: none <reason>`. Needs no secret.
Caller snippet in the header of
[`.github/workflows/spec-check.yml`](.github/workflows/spec-check.yml).

## Claude Code plugin: factory

This repo is also a Claude Code plugin marketplace. The `factory` plugin sizes each change
(S/M/L) and runs a matching pipeline: OpenSpec spec with edge cases, test writer,
implementer, specialist reviewers, and a Stop hook that keeps Claude working until the
project's gate is green. Details: [`plugins/factory/README.md`](plugins/factory/README.md).

```text
/plugin marketplace add m1-5ha/ci-shared
/plugin install factory@m1-5ha
```

## Releasing

Callers pin a commit SHA with a version comment
(`uses: m1-5ha/ci-shared/.github/workflows/dependabot-review.yml@<sha> # v1.1.0`).
Tag every change (`git tag v1.2.0 && git push --tags`): the callers' Dependabot
opens a bump PR. Claude reviews it, but it is never auto-merged: that PR already
runs the new version, which would otherwise approve and merge itself. Read the
diff and merge it by hand.

Every caller run starts with a `Secrets valid` job: a missing secret, or a merge
token that cannot read the repo, fails it in seconds with the fix in the message.

## Claude Code plugin: audit

The `audit` plugin finds bugs and dead code with several agents, remembers every verdict per
project, and fixes only confirmed findings. Commands: `/audit:setup`, `/audit:bugs`,
`/audit:clean`, `/audit:fix`, `/audit:check`. Details: [`plugins/audit/README.md`](plugins/audit/README.md).

```text
/plugin marketplace add m1-5ha/ci-shared
/plugin install audit@m1-5ha
```
