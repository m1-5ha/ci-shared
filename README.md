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
Tag every change (`git tag v1.2.0 && git push --tags`): the callers' Dependabot
opens a bump PR. Claude reviews it, but it is never auto-merged: that PR already
runs the new version, which would otherwise approve and merge itself. Read the
diff and merge it by hand.

Every caller run starts with a `Secrets valid` job: a missing secret, or a merge
token that cannot read the repo, fails it in seconds with the fix in the message.
