# Factory profile: <project name>

<!-- Read by /ship and every factory agent before they work. Keep it short: point to the
     project's CLAUDE.md / AGENTS.md / docs for detail instead of copying them. Only write
     what an agent cannot infer from the code. -->

## Commands

| Check | Command | When |
|---|---|---|
| Format | `<cmd>` | every change (the gate runs it) |
| Lint / types | `<cmd>` | every change (the gate runs it) |
| Unit tests | `<cmd> <files>` | every change (the gate runs the related ones) |
| Full suite | `<cmd>` | L, and M touching shared code, before archive |
| E2E / smoke | `<cmd>` | L, or when a path in "Risk" says so |

## Sizing: paths that raise the size

An L floor makes any change here at least L. An M floor lifts only changes that add or
change behaviour beyond /ship's S limits: fixes, copy, style and small tweaks stay S.

| Paths | Min size | Why |
|---|---|---|
| `<glob>` | L | money, auth, data migrations, privacy, release |
| `<glob>` | M | user-visible behaviour |

## UI paths

`<globs>` : a change here gets the UX reviewer. Design rules: `<DESIGN.md or doc path>`.

## Security-sensitive paths

`<globs>` : a change here gets the security reviewer.

## Edge-case checklist

Every spec scenario list and every test plan goes through this list. Drop the items that
do not apply to the change, never the ones that are inconvenient.

- Empty, one, many, huge (the realistic maximum for this app)
- Offline, slow network, timeout, server error, partial response
- Permission denied, expired session or token
- Interrupted: app killed, backgrounded, double tap, concurrent edits
- <project specific: platforms, locales, RTL, accessibility, memory floor, ...>

## Test rules

- <where tests live, naming, helpers to reuse, what to mock and what never to mock>
- A fix gets a test that fails before the fix.

## Never

- <project rules an agent tends to break, with the reason>
