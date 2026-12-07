---
name: factory-init
description: Set up the factory in the current project, or refresh it. Writes .claude/factory/ (profile, gate, spec paths), initialises OpenSpec with project context, and wires the spec check into the git hooks. Use when the user says /factory-init, asks to set up the factory, OpenSpec or the quality gate in a project, or /ship reports a missing profile.
argument-hint: "[refresh]"
---

# /factory-init: give a project its factory

Templates live in this skill's plugin: `${CLAUDE_PLUGIN_ROOT}/templates/` and
`${CLAUDE_PLUGIN_ROOT}/scripts/`. If the variable is not set in your shell, find them
with `ls ~/.claude/plugins/cache/*/factory/*/templates` or in the marketplace repo
(`plugins/factory/`).

The result, per project:

```
.claude/factory/
  profile.md        what /ship and the agents must know about this project
  gate.sh           fast checks on edited files; the Stop hook runs it
  spec-paths.txt    paths whose behaviour needs an OpenSpec change
  spec-check.sh     copy of the plugin script, so git hooks and CI need no plugin
openspec/           specs/ (source of truth), changes/, config.yaml
```

Writing into `.claude/` with the Write tool can be refused in some setups. If it is,
write the file to the scratchpad and `cp` it in.

## Steps

1. **Read the project.** `CLAUDE.md`, `AGENTS.md`, nested ones, `README`, test docs, CI
   workflows, git hooks (`core.hooksPath`), package manifests, an existing audit profile
   (`.claude/audit/profile.md`). From them collect: the stack, the exact format / lint /
   test / full-suite / E2E commands (with pinned tool paths if the project pins them), the
   risky areas, UI folders, security-sensitive folders, platform floors, locales, and
   rules agents keep breaking. Do not invent commands: use the ones the project documents
   or runs in CI.

2. **profile.md.** Fill `templates/profile.md`. Point to existing docs instead of copying
   them. The edge-case checklist must contain the project-specific items (platforms,
   locales, memory or size limits, offline modes, store rules). Target: under 150 lines.

3. **gate.sh.** Start from `templates/gate.sh`, keep only the stack's section, and use the
   project's commands. Rules:
   - It gets the edited files as arguments; check those, plus the tests that cover them
     (reuse the project's own selection logic if a hook or script already has one).
   - Formatting is applied (write mode), not only checked.
   - Target under 2 minutes on a typical change; cap the number of test files.
   - `chmod +x`. Run it once with a real file from the repo and show it passes.
   - Trust it, so the Stop hook may run it: `${CLAUDE_PLUGIN_ROOT}/scripts/trust-gate.sh .`
     (stores its sha256 in `~/.claude/factory/trusted-gates`). Any later edit to the gate
     needs a new trust; the Stop hook says so once per session.

4. **spec-paths.txt.** Start from the template with only the domains that get specs in
   step 6. It widens as specs are added. Copy `scripts/spec-check.sh` next to it and
   `chmod +x`.

5. **OpenSpec.** If `openspec` is missing: `npm install -g @fission-ai/openspec@latest`.
   Then `openspec init --tools claude --scope project --no-animation .` (the global
   profile decides the workflows; the factory expects `verify` among them:
   `openspec config set profile custom` and
   `openspec config set workflows '["propose","explore","apply","update","sync","archive","verify"]'`,
   then `openspec update .`; this is a machine-wide OpenSpec setting, say so). Merge `templates/openspec-config.yaml` into
   `openspec/config.yaml` and fill its `context` from the profile.

6. **Seed specs (only if the user asked, or on `refresh` with no specs yet).** Pick the 2
   or 3 riskiest domains from the profile. For each, use the `openspec-explore` skill to
   read the current code and write `openspec/specs/<domain>/spec.md` describing today's
   behaviour (requirements + scenarios, no wishes). Run `openspec validate --specs --strict`.
   Ask the user to read them once; they become the source of truth.

7. **Wire the spec check.**
   - Git hook: if the project has a pre-push hook, add a call to
     `.claude/factory/spec-check.sh --warn <base>` (warn first; switch to failing once
     the habit holds). Without hooks, skip and say so.
   - CI: if the repo has workflows on GitHub, show the snippet for the reusable workflow
     `m1-5ha/ci-shared/.github/workflows/spec-check.yml` (header of that file; it runs on
     PRs and pushes, reads the check from the base commit) and add it only if the user
     agrees. Commit `.claude/factory/` and `openspec/`: CI and other clones need them.
   - Plugin for every clone: add the marketplace and `factory@m1-5ha` to the project's
     committed `.claude/settings.json` (`extraKnownMarketplaces`, `enabledPlugins`).

8. **Report.** Files written, gate run time on a sample, commands found, what the user
   should review (profile risk paths, seed specs), and anything you could not determine.

## Refresh

With `refresh`: diff the profile against the current docs and CI, update commands and
paths that moved, re-run the gate once, and list what changed. Never overwrite manual
edits in `profile.md` without showing them.
