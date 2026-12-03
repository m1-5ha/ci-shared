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

## Releasing

Callers pin a commit SHA with a version comment
(`uses: m1-5ha/ci-shared/.github/workflows/dependabot-review.yml@<sha> # v1.1.0`).
Tag every change (`git tag v1.1.0 && git push --tags`): the callers' Dependabot
opens a bump PR, which the new version then reviews itself before it merges.
