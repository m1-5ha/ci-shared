#!/usr/bin/env node
// diff-impact.mjs: map uncommitted changes to the symbols they touch and the
// code that calls those symbols, from the repo's local codegraph index
// (.codegraph/codegraph.db). Used by /code-maintenance:debug-code-bugs in `diff` scope so the
// scanners get the blast radius of a change, not only the changed files.
//
//   node diff-impact.mjs [--base=HEAD] [--depth=2] [--json]
//
// Exit 0 with a result, 2 when the repo has no codegraph index (the caller
// then falls back to the plain changed-file list). Read-only: never writes the
// index. The index lags edits by about a second; line ranges of a file edited
// since the last sync can drift, which only widens the symbol match.

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

const flags = Object.fromEntries(process.argv.slice(2).map(a => {
  const m = a.match(/^--([^=]+)(?:=(.*))?$/)
  return m ? [m[1], m[2] ?? true] : [a, true]
}))
const base = flags.base || 'HEAD'
const depth = Math.max(1, Math.min(Number(flags.depth) || 2, 3))

const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
const db = path.join(root, '.codegraph', 'codegraph.db')
if (!existsSync(db)) {
  console.error('No codegraph index at ' + db)
  process.exit(2)
}

function sql(query) {
  const out = execFileSync('sqlite3', ['-readonly', '-json', db, query], { encoding: 'utf8', maxBuffer: 64 << 20 })
  return out.trim() ? JSON.parse(out) : []
}
const q = s => "'" + String(s).replace(/'/g, "''") + "'"

// 1. Changed line ranges per file (tracked diff + untracked files whole).
const ranges = new Map()
const diff = execFileSync('git', ['diff', '-U0', '--no-color', base], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 })
let current = null
for (const line of diff.split('\n')) {
  const f = line.match(/^\+\+\+ b\/(.+)$/)
  if (f) { current = f[1]; if (!ranges.has(current)) ranges.set(current, []); continue }
  if (line.startsWith('+++ /dev/null')) { current = null; continue }
  const h = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/)
  if (h && current) {
    const start = Number(h[1]); const len = h[2] === undefined ? 1 : Number(h[2])
    ranges.get(current).push([start, start + Math.max(len, 1) - 1])
  }
}
const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' })
  .split('\n').filter(Boolean)
for (const f of untracked) ranges.set(f, [[1, 1e9]])

// Generated files: their changes are codegen output, and their callers (every
// widget calls AppLocalizations) would swamp the blast radius. Globs from the
// profile's `generated_globs`, plus common defaults.
const globs = ['*.g.dart', '*.freezed.dart', '*.gr.dart', '*.mocks.dart', 'app_localizations*.dart', '*.pb.dart', '*.generated.*']
const profileFile = path.join(root, '.claude', 'audit', 'profile.md')
if (existsSync(profileFile)) {
  const m = readFileSync(profileFile, 'utf8').match(/^generated_globs:\s*(.+)$/m)
  if (m) globs.push(...m[1].split(',').map(s => s.trim()).filter(Boolean))
}
const globRe = g => new RegExp('(^|/)' + g.split('*').map(x => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*') + '$')
const genRes = globs.map(globRe)
const isGenerated = f => genRes.some(r => r.test(f))

const CODE_KINDS = "('function','method','constructor','getter','setter','class','mixin','extension','enum')"

// 2. Innermost function-like symbol around each hunk.
const changed = []
for (const [file, rs] of ranges) {
  if (!rs.length || isGenerated(file)) continue
  const nodes = sql(`select id, kind, name, qualified_name, start_line, end_line from nodes
    where file_path = ${q(file)} and kind in ${CODE_KINDS}`)
  const seen = new Set()
  for (const [a, b] of rs) {
    const hits = nodes.filter(n => n.start_line <= b && n.end_line >= a)
    // Prefer the smallest enclosing callable; fall back to the class.
    const callables = hits.filter(n => !['class', 'mixin', 'extension', 'enum'].includes(n.kind))
    const pick = (callables.length ? callables : hits)
      .sort((x, y) => (x.end_line - x.start_line) - (y.end_line - y.start_line))
    // A whole new file: every callable in it.
    const chosen = (b - a > 5000) ? callables : pick.slice(0, 1)
    for (const n of chosen) {
      if (seen.has(n.id)) continue
      seen.add(n.id)
      changed.push({ id: n.id, file, symbol: n.qualified_name || n.name, kind: n.kind, line: n.start_line })
    }
  }
}

// 3. Callers up to `depth` hops, through calls and references. Only changed
// callables seed the walk: a field or constant edited in a class body would
// otherwise pull in every file that names the class.
const TYPE_KINDS = ['class', 'mixin', 'extension', 'enum']
const callers = new Map()
let frontier = changed.filter(c => !TYPE_KINDS.includes(c.kind)).map(c => c.id)
const visited = new Set(frontier)
for (let d = 1; d <= depth && frontier.length; d++) {
  const next = []
  for (let i = 0; i < frontier.length; i += 200) {
    const ids = frontier.slice(i, i + 200).map(q).join(',')
    const rows = sql(`select e.target as target, n.id as id, n.name as name, n.qualified_name as qn,
        n.file_path as file, n.start_line as line, n.kind as kind
      from edges e join nodes n on n.id = e.source
      where e.target in (${ids}) and e.kind in ('calls','references','instantiates')
        and n.kind not in ('file','import')`)
    for (const r of rows) {
      if (visited.has(r.id)) continue
      visited.add(r.id)
      next.push(r.id)
      callers.set(r.id, { file: r.file, symbol: r.qn || r.name, kind: r.kind, line: r.line, depth: d })
    }
  }
  frontier = next
}

const isTest = f => /(^|\/)(test|integration_test|__tests__|spec)\//.test(f) || /_test\.\w+$|\.test\.\w+$|\.spec\.\w+$/.test(f)
const changedFiles = [...ranges.keys()]
const callerList = [...callers.values()].filter(c => !changedFiles.includes(c.file) && !isGenerated(c.file))
const byFile = new Map()
for (const c of callerList) {
  if (!byFile.has(c.file)) byFile.set(c.file, [])
  byFile.get(c.file).push(c)
}
const callerFiles = [...byFile.entries()]
  .map(([file, list]) => ({ file, test: isTest(file), symbols: list.sort((a, b) => a.depth - b.depth).map(c => `${c.symbol}:${c.line}`), minDepth: Math.min(...list.map(c => c.depth)) }))
  .sort((a, b) => a.test - b.test || a.minDepth - b.minDepth || b.symbols.length - a.symbols.length)

const result = {
  base,
  depth,
  changedFiles: changedFiles.filter(f => !isGenerated(f)),
  generatedFiles: changedFiles.filter(isGenerated),
  changedSymbols: changed.map(({ id, ...c }) => c),
  callerFiles: callerFiles.filter(f => !f.test),
  testFiles: callerFiles.filter(f => f.test).map(f => f.file),
}

if (flags.json) {
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
} else {
  console.log(`Changed: ${result.changedFiles.length} file(s) (+${result.generatedFiles.length} generated), ${result.changedSymbols.length} symbol(s)`)
  for (const c of result.changedSymbols) console.log(`  ${c.file}:${c.line} ${c.symbol}`)
  console.log(`Callers (depth <= ${depth}): ${result.callerFiles.length} file(s)`)
  for (const f of result.callerFiles.slice(0, 40)) console.log(`  [d${f.minDepth}] ${f.file}: ${f.symbols.slice(0, 6).join(', ')}${f.symbols.length > 6 ? ` +${f.symbols.length - 6}` : ''}`)
  if (result.testFiles.length) console.log(`Tests touching them: ${result.testFiles.length}`)
}
