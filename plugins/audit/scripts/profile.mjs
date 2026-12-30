#!/usr/bin/env node
/**
 * profile.mjs — the repo-awareness layer of the audit.
 *
 * ## Why this exists
 *
 * The audit ENGINE (the skill and these scripts) ships in a plugin and
 * knows nothing about any particular repo. Everything repo-specific — the
 * stack, the subsystems, the invariants that encode this codebase's real past
 * bugs — lives in ONE tracked file in the audited repo:
 *
 *     <repo>/.claude/audit/profile.md
 *
 * ## The constraint that shapes the design
 *
 * Workflow scripts run with NO filesystem access, so the engine cannot read
 * the profile itself. The slash command reads it (commands have Bash/Read) and
 * passes it through `args`. To keep `args` small AND authoritative:
 *
 *   - the INDEX (keys, labels, paths, categories) is inlined into args   — small
 *   - each scanner's long prose block is read FROM DISK BY THE AGENT     — exact
 *
 * That second half matters: a model asked to copy 15 KB of invariant prose into
 * a tool call will paraphrase it. Having the agent open the file instead means
 * every agent sees the text the human actually wrote.
 *
 * ## Commands
 *   detect    [--json]           infer stack/roots/verify commands from manifests
 *   index     [--json]           parse the profile into the compact args payload
 *   validate                     check the profile is well-formed; exit 1 if not
 *   scaffold  [--out=PATH]       print a starter profile (from detect + layout)
 *   section   --scanner=KEY      print one scanner's full block (debugging aid)
 *
 * Zero dependencies, Node >= 18.
 */

import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, resolve, dirname, relative } from 'node:path'

// ---------------------------------------------------------------------------
// Repo root — always the AUDITED repo, never this script's own checkout.
// ---------------------------------------------------------------------------

function findRepoRoot(start) {
  let dir = resolve(start)
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir
    const parent = dirname(dir)
    if (parent === dir) return resolve(start)
    dir = parent
  }
}

const REPO_ROOT = findRepoRoot(process.env.CLAUDE_PROJECT_DIR || process.cwd())
const PROFILE_PATH = join(REPO_ROOT, '.claude', 'audit', 'profile.md')
const PROFILE_REL = '.claude/audit/profile.md'

// ---------------------------------------------------------------------------
// Stack detection — manifest file => stack fingerprint.
//
// Ordered most-specific first: a Flutter repo has a pubspec.yaml AND maybe a
// package.json for tooling, and the pubspec is the truer answer.
// ---------------------------------------------------------------------------

const STACK_SIGNATURES = [
  {
    manifest: 'pubspec.yaml', language: 'Dart',
    detect: t => /flutter:/.test(t) ? 'Flutter (Dart)' : 'Dart',
    roots: ['lib', 'test', 'ios', 'android'],
    verify: { analyze: 'flutter analyze', test: 'flutter test', format: 'dart format .' },
    generated: ['*.g.dart', '*.freezed.dart', '*.gr.dart', '*.mocks.dart'],
    concurrency: 'Dart single-threaded event loop — a synchronous chain between two awaits runs atomically, so a "race" that never yields is not a race. True parallelism only via isolates.',
    libs: { riverpod: 'Riverpod', freezed: 'Freezed', drift: 'Drift', bloc: 'BLoC', get_it: 'get_it' },
  },
  {
    // Ordered BEFORE package.json: a repo with a composer.json is PHP-primary
    // essentially always, even when it also ships a JS build for its frontend.
    // The JS stack still surfaces via `secondary`.
    manifest: 'composer.json', language: 'PHP',
    detect: t => {
      const all = { ...(safeJson(t)?.require || {}), ...(safeJson(t)?.['require-dev'] || {}) }
      if (all['laravel/framework']) return 'Laravel (PHP)'
      if (all['symfony/framework-bundle']) return 'Symfony (PHP)'
      if (all['slim/slim']) return 'Slim (PHP)'
      return 'PHP'
    },
    roots: ['app', 'src', 'routes', 'database', 'config', 'tests', 'resources'],
    verify: {
      analyze: './vendor/bin/phpstan analyse --memory-limit=1G',
      test: 'php artisan test',
      format: './vendor/bin/pint --test',
    },
    generated: ['vendor/**', 'bootstrap/cache/**', 'storage/framework/**', 'public/build/**', '_ide_helper.php'],
    concurrency: 'Shared-nothing per request: PHP-FPM workers share no memory, so an in-process guard (a static, a singleton) enforces NOTHING across concurrent requests. Every cross-request invariant needs a DB transaction, a row lock, or an atomic cache lock. Queue jobs are at-least-once and run in separate processes.',
    libs: { 'laravel/octane': 'Octane', 'livewire/livewire': 'Livewire', 'inertiajs/inertia-laravel': 'Inertia', 'laravel/horizon': 'Horizon', 'filament/filament': 'Filament' },
  },
  {
    manifest: 'package.json', language: 'JavaScript/TypeScript',
    detect: t => {
      const j = safeJson(t) || {}
      const all = { ...(j.dependencies || {}), ...(j.devDependencies || {}) }
      if (all.astro) return 'Astro (TypeScript)'
      if (all.next) return 'Next.js (TypeScript/React)'
      if (all.nuxt || all.nuxt3) return 'Nuxt (Vue/TypeScript)'
      if (all['@sveltejs/kit']) return 'SvelteKit (TypeScript)'
      if (all['@remix-run/react']) return 'Remix (TypeScript/React)'
      if (all['@nestjs/core']) return 'NestJS (TypeScript)'
      if (all.react) return 'React (TypeScript)'
      if (all.express || all.fastify || all.koa) return 'Node.js server (TypeScript)'
      if (all.vue) return 'Vue'
      if (all.svelte) return 'Svelte'
      return 'Node.js (JavaScript/TypeScript)'
    },
    roots: ['src', 'app', 'lib', 'test', 'tests', 'packages'],
    verify: { analyze: 'npm run lint', test: 'npm test', format: 'npm run format' },
    generated: ['*.d.ts', 'dist/**', '.astro/**', '.next/**', '.nuxt/**', '*.generated.ts'],
    concurrency: 'Single-threaded event loop with async/await — synchronous code between awaits is atomic. Worker threads and multiple processes are the only true parallelism.',
    libs: {},
  },
  {
    manifest: 'go.mod', language: 'Go',
    detect: () => 'Go',
    roots: ['cmd', 'internal', 'pkg'],
    verify: { analyze: 'go vet ./...', test: 'go test ./...', format: 'gofmt -l .' },
    generated: ['*_gen.go', '*.pb.go', 'mock_*.go'],
    concurrency: 'Real OS-thread parallelism via goroutines. Shared mutable state needs a mutex or channel — data races are genuine here, unlike single-event-loop languages.',
    libs: {},
  },
  {
    manifest: 'Cargo.toml', language: 'Rust',
    detect: () => 'Rust',
    roots: ['src', 'tests', 'benches'],
    verify: { analyze: 'cargo clippy -- -D warnings', test: 'cargo test', format: 'cargo fmt --check' },
    generated: ['target/**'],
    concurrency: 'Ownership + Send/Sync prevent data races at compile time. Hunt logic races, deadlocks, panics, and unsafe blocks instead.',
    libs: {},
  },
  {
    manifest: 'pyproject.toml', language: 'Python',
    detect: t => /django/i.test(t) ? 'Django (Python)' : /fastapi/i.test(t) ? 'FastAPI (Python)' : 'Python',
    roots: ['src', 'tests', 'app'],
    verify: { analyze: 'ruff check .', test: 'pytest', format: 'ruff format --check .' },
    generated: ['*_pb2.py', 'migrations/**'],
    concurrency: 'GIL serialises bytecode, but threads still interleave between bytecodes — shared mutable state needs a lock. asyncio code is atomic between awaits.',
    libs: {},
  },
  {
    manifest: 'requirements.txt', language: 'Python',
    detect: () => 'Python',
    roots: ['src', 'tests', 'app'],
    verify: { analyze: 'ruff check .', test: 'pytest', format: '' },
    generated: ['*_pb2.py', 'migrations/**'],
    concurrency: 'GIL serialises bytecode, but threads still interleave between bytecodes — shared mutable state needs a lock. asyncio code is atomic between awaits.',
    libs: {},
  },
  {
    manifest: 'Gemfile', language: 'Ruby',
    detect: t => /rails/.test(t) ? 'Ruby on Rails' : 'Ruby',
    roots: ['app', 'lib', 'spec', 'test'],
    verify: { analyze: 'bundle exec rubocop', test: 'bundle exec rspec', format: '' },
    generated: ['db/schema.rb'],
    concurrency: 'GVL serialises Ruby code in MRI; IO releases it. Threads and fibers still interleave — shared state needs a mutex.',
    libs: {},
  },
  {
    manifest: 'pom.xml', language: 'Java',
    detect: t => /spring-boot/.test(t) ? 'Spring Boot (Java)' : 'Java (Maven)',
    roots: ['src/main/java', 'src/test/java'],
    verify: { analyze: 'mvn -q compile', test: 'mvn test', format: '' },
    generated: ['target/**', '*Generated*.java'],
    concurrency: 'Real thread parallelism. The JMM makes unsynchronised shared state a genuine data race; check happens-before on every shared field.',
    libs: {},
  },
  {
    manifest: 'build.gradle', language: 'Java/Kotlin',
    detect: () => 'Kotlin/Java (Gradle)',
    roots: ['src/main', 'src/test'],
    verify: { analyze: './gradlew lint', test: './gradlew test', format: '' },
    generated: ['build/**'],
    concurrency: 'Real thread parallelism; coroutines multiplex over a thread pool. Unsynchronised shared state is a genuine data race.',
    libs: {},
  },
]

function safeJson(t) { try { return JSON.parse(t) } catch { return null } }

export function detectStack(root = REPO_ROOT) {
  const found = []
  for (const sig of STACK_SIGNATURES) {
    const p = join(root, sig.manifest)
    if (!existsSync(p)) continue
    const text = readFileSync(p, 'utf8')
    // Match a real dependency DECLARATION, not a bare substring. The key may be
    // part of a longer package name (`flutter_riverpod:`, `"@nestjs/core":`), so
    // allow name characters around it — but require the trailing `:`/`=` so a
    // mention inside a comment or URL never counts.
    const libs = Object.entries(sig.libs)
      .filter(([k]) => new RegExp(`^\\s*["']?[\\w@/.-]*${k}[\\w@/.-]*["']?\\s*[:=]`, 'im').test(text))
      .map(([, v]) => v)
    found.push({
      manifest: sig.manifest,
      language: sig.language,
      stack: sig.detect(text) + (libs.length ? ` + ${libs.join(' + ')}` : ''),
      sourceRoots: sig.roots.filter(r => existsSync(join(root, r))),
      verify: sig.verify,
      generatedGlobs: sig.generated,
      concurrencyModel: sig.concurrency,
    })
  }
  if (!found.length) {
    return {
      manifest: null, language: 'unknown', stack: 'unknown (no recognised manifest)',
      sourceRoots: ['src', 'lib', 'app'].filter(r => existsSync(join(root, r))),
      verify: {}, generatedGlobs: [], concurrencyModel: '',
      secondary: [],
    }
  }
  // Most specific wins; the rest are reported so a polyglot repo is visible.
  return { ...found[0], secondary: found.slice(1).map(f => f.stack) }
}

/** Directories that are never a subsystem: vendored deps, build output, assets. */
const SKIP_DIRS = new Set([
  'node_modules', 'build', 'target', 'dist', 'out', 'vendor', 'Pods', 'Carthage',
  'DerivedData', '__pycache__', 'venv', '.venv', 'coverage', 'generated', 'gen',
  'assets', 'Assets', 'images', 'img', 'fonts', 'metadata', 'fastlane', 'docs',
])
const SKIP_SUFFIX = ['.xcassets', '.xcodeproj', '.xcworkspace', '.framework', '.bundle', '.egg-info']
const CODE_EXT = /\.(dart|ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|java|kt|kts|swift|m|mm|c|h|cc|cpp|hpp|cs|php|scala|ex|exs|vue|svelte)$/i

/**
 * Directories under each source root that actually contain code — the raw
 * material for scanner sections. A directory with no source files (asset bundles,
 * vendored pods, metadata trees) is not a subsystem and must not become a scanner.
 */
export function surveyLayout(root = REPO_ROOT, sourceRoots = []) {
  const out = []
  const codeFileCount = rel => {
    try {
      return readdirSync(join(root, rel), { withFileTypes: true })
        .filter(d => d.isFile() && CODE_EXT.test(d.name)).length
    } catch { return 0 }
  }
  const walk = (rel, depth) => {
    const abs = join(root, rel)
    if (!existsSync(abs)) return
    let entries
    try { entries = readdirSync(abs, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (!e.isDirectory()) continue
      if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue
      if (SKIP_SUFFIX.some(s => e.name.endsWith(s))) continue
      const childRel = `${rel}/${e.name}`
      // Count code in this dir plus one level down, so a pure container dir
      // (lib/src/) still registers via its children.
      let files = codeFileCount(childRel)
      try {
        for (const sub of readdirSync(join(root, childRel), { withFileTypes: true })) {
          if (sub.isDirectory() && !SKIP_DIRS.has(sub.name) && !sub.name.startsWith('.')) {
            files += codeFileCount(`${childRel}/${sub.name}`)
          }
        }
      } catch { /* ignore */ }
      if (files > 0) out.push({ path: childRel, files })
      if (depth > 0) walk(childRel, depth - 1)
    }
  }
  for (const r of sourceRoots) walk(r, 1)
  // Drop container directories whose children are already listed: `lib/src` and
  // `lib/src/orders` as two scanners would double-scan the same files.
  const leaves = out.filter(a => !out.some(b => b !== a && b.path.startsWith(a.path + '/')))
  // Production code first, then by size. A scaffold that opens with `test/unit`
  // invites scanners aimed at the tests instead of the code under test.
  const isTest = p => /(^|\/)(test|tests|spec|specs|__tests__|e2e)(\/|$)/.test(p)
  return leaves.sort((a, b) => (isTest(a.path) - isTest(b.path)) || (b.files - a.files))
}

// ---------------------------------------------------------------------------
// Profile parsing
//
// Format is deliberately flat so it parses with regex and no YAML dependency:
//   * `---` fenced frontmatter, one `key: value` per line, no nesting
//   * `# Constraints` / `# Never flag` prose sections
//   * `## scanner: KEY — LABEL` sections, each with `paths:` / `categories:` /
//     `regressions:` metadata lines, then free prose the AGENT reads from disk.
// ---------------------------------------------------------------------------

const LIST_KEYS = new Set(['source_roots', 'generated_globs', 'scanner_order'])

export function parseProfile(text, path = PROFILE_REL) {
  const errors = []
  // Tolerate leading blank lines and HTML comments before the frontmatter —
  // authors legitimately put a "how to use this file" note at the top, and
  // rejecting it would be a confusing failure for a purely cosmetic reason.
  const lead = text.match(/^(?:\s*<!--[\s\S]*?-->\s*)*/)
  const offset = lead ? lead[0].length : 0
  text = text.slice(offset)
  const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)
  const meta = {}
  if (fmMatch) {
    for (const line of fmMatch[1].split(/\r?\n/)) {
      if (!line.trim() || line.trim().startsWith('#')) continue
      const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/)
      if (!m) { errors.push(`frontmatter line is not \`key: value\`: ${line.trim()}`); continue }
      const [, k, v] = m
      meta[k] = LIST_KEYS.has(k)
        ? v.split(',').map(s => s.trim()).filter(Boolean)
        : v.trim()
    }
  } else {
    errors.push('missing `---` frontmatter block at the top of the file')
  }

  const body = fmMatch ? text.slice(fmMatch[0].length) : text

  // Split on top-level `# ` headings by line rather than with a regex lookahead.
  // (A `(?=^#\s|\Z)` terminator is a trap here: JS has no \Z, so under the `i`
  // flag it degrades to a literal `z` and silently truncates the section at its
  // first letter z — losing most of the prose with no error.)
  const lines = body.split(/\r?\n/)
  const topLevel = new Map()
  let current = null
  for (const line of lines) {
    const h = line.match(/^#\s+(.+?)\s*$/)
    if (h) { current = h[1].toLowerCase(); topLevel.set(current, []); continue }
    if (current) topLevel.get(current).push(line)
  }
  const sectionProse = name => (topLevel.get(name.toLowerCase()) || []).join('\n').trim()

  // Scanner sections. Accept `—`, `-`, `:` or nothing between key and label.
  const scanners = []
  const scannerRe = /^##\s*scanner\s*:\s*([A-Za-z0-9_.-]+)\s*(?:[—–:-]\s*(.+?))?\s*$/gim
  const hits = [...body.matchAll(scannerRe)]
  hits.forEach((hit, i) => {
    const start = hit.index + hit[0].length
    const end = i + 1 < hits.length ? hits[i + 1].index : body.length
    const block = body.slice(start, end)
    const metaLine = key => {
      const m = block.match(new RegExp(`^${key}[ \\t]*:[ \\t]*(.+)$`, 'im'))
      return m ? m[1].split(',').map(s => s.trim()).filter(Boolean) : []
    }
    const key = hit[1].trim()
    const label = (hit[2] || '').trim() || key
    const paths = metaLine('paths')
    if (!paths.length) errors.push(`scanner ${key} has no \`paths:\` line — file→scanner mapping will silently drop changed files`)
    if (block.trim().length < 80) errors.push(`scanner ${key} block looks empty (< 80 chars of brief)`)
    scanners.push({
      key, label, paths,
      categories: metaLine('categories'),
      regressions: metaLine('regressions'),
      briefChars: block.trim().length,
    })
  })
  if (!scanners.length) errors.push('no `## scanner: KEY — label` sections found')

  const dupes = scanners.map(s => s.key).filter((k, i, a) => a.indexOf(k) !== i)
  if (dupes.length) errors.push(`duplicate scanner keys: ${[...new Set(dupes)].join(', ')}`)

  return {
    path,
    stack: meta.stack || 'unknown',
    targets: meta.targets || '',
    concurrencyModel: meta.concurrency_model || '',
    sourceRoots: meta.source_roots || [],
    generatedGlobs: meta.generated_globs || [],
    verify: {
      analyze: meta.verify_analyze || '',
      test: meta.verify_test || '',
      format: meta.verify_format || '',
      codegen: meta.verify_codegen || '',
    },
    severityNote: meta.severity_note || '',
    constraints: sectionProse('Constraints'),
    neverFlag: sectionProse('Never flag'),
    scanners,
    errors,
  }
}

/** Placeholder text of `scaffold` that nobody replaced. */
const PLACEHOLDER = /<(what this subsystem|Encode real past bugs|a real user action|runtime floor|what makes a bug|Prose injected|Behaviour that reads|thing>)/g
export function unfilled(text) {
  return [...new Set([...text.matchAll(PLACEHOLDER)].map(m => m[1].replace('>', '')))]
}

export function loadProfile() {
  if (!existsSync(PROFILE_PATH)) return null
  return parseProfile(readFileSync(PROFILE_PATH, 'utf8'), PROFILE_REL)
}

/**
 * The payload handed to the workflow via `args.profile`.
 *
 * Long per-scanner prose is deliberately NOT included — only `path` + each
 * scanner's key. Agents open the profile and read their own section, so the
 * brief they act on is byte-identical to what the human wrote.
 */
export function toArgsPayload(profile) {
  return {
    path: profile.path,
    stack: profile.stack,
    targets: profile.targets,
    concurrencyModel: profile.concurrencyModel,
    constraints: profile.constraints,
    neverFlag: profile.neverFlag,
    severityNote: profile.severityNote,
    sourceRoots: profile.sourceRoots,
    generatedGlobs: profile.generatedGlobs,
    verify: profile.verify,
    scanners: profile.scanners.map(s => ({
      key: s.key, label: s.label, paths: s.paths,
      categories: s.categories, regressions: s.regressions,
    })),
  }
}

// ---------------------------------------------------------------------------
// Scaffold — a starter profile derived from what is actually in the repo.
// ---------------------------------------------------------------------------

function scaffold(root = REPO_ROOT) {
  const d = detectStack(root)
  const layout = surveyLayout(root, d.sourceRoots).slice(0, 8)
  const keyFor = i => String.fromCharCode(65 + i) // A, B, C…
  const scannerSections = layout.map((l, i) => `## scanner: ${keyFor(i)} — ${l.path.split('/').pop()}
paths: ${l.path}/**
categories: correctness, resource-leak, error-handling
regressions:

### Invariants to prove or disprove
- INV-${keyFor(i)}1: <what this subsystem MUST guarantee — write the guarantee, not the code>
  <Encode real past bugs here. An invariant that names a bug you actually shipped
   is worth ten generic ones, because it turns a one-off fix into a checked-every-run guarantee.>

### Journeys to trace end to end
1. <a real user action or state transition that crosses this subsystem>

### Files
Primary: ${l.path}/
Secondary:
`).join('\n')

  return `---
stack: ${d.stack}
targets: <runtime floor — OS versions, memory ceiling, browsers; delete if not applicable>
source_roots: ${d.sourceRoots.join(', ') || 'src'}
concurrency_model: ${d.concurrencyModel}
verify_analyze: ${d.verify.analyze || ''}
verify_test: ${d.verify.test || ''}
verify_format: ${d.verify.format || ''}
verify_codegen:
generated_globs: ${(d.generatedGlobs || []).join(', ')}
severity_note: <what makes a bug CRITICAL *in this product* — e.g. "OOM on 1GB devices", "data loss", "PII leak">
---

# Constraints

<Prose injected into EVERY scanning agent. Keep it to what changes a verdict:
 - hard runtime floors (violating one IS the bug)
 - architectural invariants that look like bugs but are intentional
 - the concurrency model, if it decides what counts as a race>

# Never flag

<Behaviour that reads as a bug to a fresh reader but is correct by design.
 Each entry here is tokens you never spend again on a re-litigated non-bug.>

- <thing> — <why it is intentional>

# Scanners

${scannerSections}`
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const HELP = `profile.mjs — repo profile for the audit

  node profile.mjs detect   [--json]        infer stack, source roots, verify commands
  node profile.mjs index    [--json]        parse the profile into the workflow args payload
  node profile.mjs validate                 check the profile; exit 1 if malformed
  node profile.mjs scaffold                 print a starter profile for this repo
  node profile.mjs section --scanner=KEY    print one scanner's full block

Repo root: resolved from CLAUDE_PROJECT_DIR or cwd (never this script's location).
Profile:   <repo>/.claude/audit/profile.md
`

function main(argv) {
  const cmd = argv[0]
  const flags = {}
  for (const a of argv.slice(1)) {
    const m = a.match(/^--([^=]+)(?:=(.*))?$/)
    if (m) flags[m[1]] = m[2] === undefined ? true : m[2]
  }

  if (!cmd || cmd === 'help' || flags.help) { process.stdout.write(HELP); return 0 }

  if (cmd === 'detect') {
    const d = detectStack()
    if (flags.json) { process.stdout.write(JSON.stringify(d, null, 2) + '\n'); return 0 }
    process.stdout.write(
      `stack:        ${d.stack}\n` +
      `manifest:     ${d.manifest || '(none found)'}\n` +
      `source roots: ${d.sourceRoots.join(', ') || '(none)'}\n` +
      `analyze:      ${d.verify.analyze || '(unknown)'}\n` +
      `test:         ${d.verify.test || '(unknown)'}\n` +
      (d.secondary?.length ? `also present: ${d.secondary.join(', ')}\n` : '')
    )
    return 0
  }

  if (cmd === 'scaffold') { process.stdout.write(scaffold()); return 0 }

  const profile = loadProfile()
  if (!profile) {
    process.stderr.write(`No profile at ${PROFILE_REL}. Run \`/audit:setup\` to create one.\n`)
    return 2
  }

  if (cmd === 'validate') {
    const left = unfilled(readFileSync(PROFILE_PATH, 'utf8'))
    if (left.length) profile.errors.push(`scaffold placeholders not filled in: ${left.map(s => `<${s}…>`).join(', ')}`)
    if (profile.errors.length) {
      process.stderr.write(`Profile ${PROFILE_REL} has ${profile.errors.length} problem(s):\n`)
      for (const e of profile.errors) process.stderr.write(`  - ${e}\n`)
      return 1
    }
    process.stdout.write(`OK — ${profile.scanners.length} scanner(s): ${profile.scanners.map(s => s.key).join(', ')}\n`)
    return 0
  }

  if (cmd === 'index') {
    const payload = toArgsPayload(profile)
    if (flags.json !== false) { process.stdout.write(JSON.stringify(payload, null, 2) + '\n') }
    if (profile.errors.length) {
      process.stderr.write(`\nwarning: ${profile.errors.length} profile problem(s) — run \`validate\`\n`)
    }
    return 0
  }

  if (cmd === 'section') {
    const key = flags.scanner
    if (!key) { process.stderr.write('section requires --scanner=KEY\n'); return 2 }
    const text = readFileSync(PROFILE_PATH, 'utf8')
    // Keys may hold regex characters (`2.A`), and JS has no \Z: split instead.
    const block = text.split(/^(?=##\s*scanner\s*:)/im)
      .find(b => b.match(/^##\s*scanner\s*:\s*([A-Za-z0-9_.-]+)/i)?.[1].toLowerCase() === String(key).toLowerCase())
    if (!block) { process.stderr.write(`no scanner section \`${key}\`\n`); return 1 }
    process.stdout.write(block.trim() + '\n')
    return 0
  }

  process.stderr.write(`Unknown command \`${cmd}\`\n\n${HELP}`)
  return 2
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exit(main(process.argv.slice(2)))
}
