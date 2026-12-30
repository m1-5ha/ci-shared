/**
 * Tests for profile.mjs. Zero dependencies, Node >= 18:
 *   node --test scripts/profile.test.mjs
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseProfile, toArgsPayload } from './profile.mjs'

const MINIMAL = `---
stack: Go
source_roots: cmd, internal
verify_test: go test ./...
---

# Constraints

Real parallelism via goroutines.

# Scanners

## scanner: A — api
paths: internal/api/**
categories: authz, correctness
regressions: regression_missing_scope

### Invariants
- INV-A1: every handler validates its input before touching the database, on every path.

### Files
Primary: internal/api/
`

describe('frontmatter', () => {
  test('parses flat key: value pairs', () => {
    const p = parseProfile(MINIMAL)
    assert.equal(p.stack, 'Go')
    assert.equal(p.verify.test, 'go test ./...')
  })

  test('splits list-valued keys on commas', () => {
    const p = parseProfile(MINIMAL)
    assert.deepEqual(p.sourceRoots, ['cmd', 'internal'])
  })

  test('tolerates a leading HTML comment', () => {
    const p = parseProfile(`<!-- how to use this file -->\n\n${MINIMAL}`)
    assert.equal(p.stack, 'Go')
    assert.equal(p.errors.length, 0)
  })

  test('reports a missing frontmatter block', () => {
    const p = parseProfile('# Scanners\n\n## scanner: A — x\npaths: a/**\n' + 'x'.repeat(100))
    assert.ok(p.errors.some(e => /frontmatter/.test(e)))
  })
})

describe('prose sections', () => {
  // Regression: the terminator was `(?=^#\s|\Z)`. JS has no \Z, so under the `i`
  // flag it degraded to a literal `z` and truncated the section at its first
  // letter z — silently losing most of the text the human wrote.
  test('are not truncated at a letter z', () => {
    const text = MINIMAL.replace(
      'Real parallelism via goroutines.',
      'Horizontally scaled: an in-memory guard enforces nothing across pods.'
    )
    const p = parseProfile(text)
    assert.ok(
      p.constraints.endsWith('across pods.'),
      `constraints was truncated: ${JSON.stringify(p.constraints)}`
    )
  })

  test('stop at the next top-level heading', () => {
    const p = parseProfile(MINIMAL)
    assert.ok(!/scanner:/.test(p.constraints))
  })

  test('are empty, not undefined, when absent', () => {
    const p = parseProfile(MINIMAL)
    assert.equal(p.neverFlag, '')
  })
})

describe('scanner sections', () => {
  test('parses key, label and metadata lines', () => {
    const [s] = parseProfile(MINIMAL).scanners
    assert.equal(s.key, 'A')
    assert.equal(s.label, 'api')
    assert.deepEqual(s.paths, ['internal/api/**'])
    assert.deepEqual(s.categories, ['authz', 'correctness'])
    assert.deepEqual(s.regressions, ['regression_missing_scope'])
  })

  test('accepts em dash, hyphen or colon as the label separator', () => {
    for (const sep of ['—', '-', ':']) {
      const text = MINIMAL.replace('## scanner: A — api', `## scanner: A ${sep} api`)
      const [s] = parseProfile(text).scanners
      assert.equal(s.label, 'api', `separator ${sep}`)
    }
  })

  test('falls back to the key when no label is given', () => {
    const [s] = parseProfile(MINIMAL.replace('## scanner: A — api', '## scanner: A')).scanners
    assert.equal(s.label, 'A')
  })

  test('flags a scanner with no paths — it would silently own no files', () => {
    const p = parseProfile(MINIMAL.replace('paths: internal/api/**\n', ''))
    assert.ok(p.errors.some(e => /no `paths:`/.test(e)))
  })

  test('flags an effectively empty brief', () => {
    const p = parseProfile(`---
stack: Go
---
# Scanners

## scanner: A — api
paths: a/**
`)
    assert.ok(p.errors.some(e => /looks empty/.test(e)))
  })

  test('flags duplicate keys', () => {
    const p = parseProfile(MINIMAL + MINIMAL.slice(MINIMAL.indexOf('## scanner:')))
    assert.ok(p.errors.some(e => /duplicate scanner keys/.test(e)))
  })

  test('flags a profile with no scanners at all', () => {
    const p = parseProfile('---\nstack: Go\n---\n\n# Constraints\n\nnothing here.\n')
    assert.ok(p.errors.some(e => /no `## scanner:/.test(e)))
  })

  test('keeps sibling scanners separate', () => {
    const p = parseProfile(MINIMAL + `
## scanner: B — jobs
paths: internal/jobs/**
categories: idempotency

### Invariants
- INV-B1: every handler is safe to run twice, because delivery is at-least-once.
`)
    assert.deepEqual(p.scanners.map(s => s.key), ['A', 'B'])
    assert.deepEqual(p.scanners[1].categories, ['idempotency'])
  })
})

describe('args payload', () => {
  test('carries the shared prose but NOT the per-scanner briefs', () => {
    const payload = toArgsPayload(parseProfile(MINIMAL))
    assert.equal(payload.constraints, 'Real parallelism via goroutines.')
    // Long briefs stay on disk: each agent reads its own section, so the text it
    // acts on is byte-identical to what the human wrote (and args stays small).
    assert.ok(!JSON.stringify(payload).includes('INV-A1'))
  })

  test('carries enough for the engine to route scope', () => {
    const payload = toArgsPayload(parseProfile(MINIMAL))
    assert.deepEqual(
      payload.scanners.map(s => ({ key: s.key, paths: s.paths })),
      [{ key: 'A', paths: ['internal/api/**'] }]
    )
    assert.ok(payload.path)
  })
})

describe('command line', () => {
  const tool = fileURLToPath(new URL('./profile.mjs', import.meta.url))
  const repoWith = text => {
    const dir = mkdtempSync(join(tmpdir(), 'profile-'))
    execFileSync('git', ['init', '-q'], { cwd: dir })
    mkdirSync(join(dir, 'src/api'), { recursive: true }); mkdirSync(join(dir, '.claude/audit'), { recursive: true })
    writeFileSync(join(dir, 'src/api/a.ts'), 'export {}\n'); writeFileSync(join(dir, 'package.json'), '{}')
    if (text) writeFileSync(join(dir, '.claude/audit/profile.md'), text)
    return dir
  }
  const run = (dir, ...args) => spawnSync('node', [tool, ...args], { encoding: 'utf8', cwd: dir, env: { ...process.env, CLAUDE_PROJECT_DIR: dir } })

  test('validate refuses the scaffold nobody filled in', () => {
    const dir = repoWith()
    writeFileSync(join(dir, '.claude/audit/profile.md'), run(dir, 'scaffold').stdout)
    const out = run(dir, 'validate')
    assert.equal(out.status, 1)
    assert.match(out.stderr, /placeholders not filled in/)
    rmSync(dir, { recursive: true, force: true })
  })

  test('validate accepts a filled profile and section prints its last scanner', () => {
    const dir = repoWith(MINIMAL)
    assert.equal(run(dir, 'validate').status, 0)
    const out = run(dir, 'section', '--scanner=A')
    assert.equal(out.status, 0)
    assert.match(out.stdout, /Primary: internal\/api\//)
    rmSync(dir, { recursive: true, force: true })
  })

  test('runs through a link and from a folder with a space', () => {
    const dir = repoWith(MINIMAL)
    symlinkSync(fileURLToPath(new URL('.', import.meta.url)), join(dir, 'my tools'))
    const out = spawnSync('node', [join(dir, 'my tools', 'profile.mjs'), 'validate'], { encoding: 'utf8', cwd: dir, env: { ...process.env, CLAUDE_PROJECT_DIR: dir } })
    assert.match(out.stdout, /^OK/)
    rmSync(dir, { recursive: true, force: true })
  })

  test('the payload carries the generated globs and the source roots', () => {
    const p = toArgsPayload(parseProfile(MINIMAL.replace('stack: Go', 'stack: Go\ngenerated_globs: *.pb.go, gen/**')))
    assert.deepEqual(p.generatedGlobs, ['*.pb.go', 'gen/**'])
    assert.deepEqual(p.sourceRoots, ['cmd', 'internal'])
  })
})
