#!/usr/bin/env node
/**
 * deadcode.mjs: names that are declared and never used, by counting words. For
 * the stacks without a resolver of their own (Dart has deadcode.dart, a repo
 * with knip has knip). Prints CANDIDATES for an audit agent to judge.
 *
 *   node deadcode.mjs [--out=PATH] [--repo-root=DIR]
 *
 * A name is a candidate when the whole repo (code, templates, config, native
 * twins) holds no more occurrences of it than declarations. So it MISSES a dead
 * name that some other code also uses, and it is WRONG where a framework calls
 * by convention or a name is built from strings.
 *
 * Kinds: `unused`, `test-only`, and `file-unreferenced` (a component or module
 * whose name no other file mentions). Same output shape as deadcode.dart.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { basename, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isTest, sourceFiles } from './coverage.mjs'
import { findRepoRoot } from './ledger.mjs'

const SKIP_TEXT = /(\.(md|mdx|txt|rst|lock|map|svg|csv|png|jpe?g|webp|gif|ico|pdf|zip|gz|woff2?|ttf|otf|mp[34]|mov|so|a|jar|wasm|bin|onnx|db|sqlite)|(^|\/)(package-lock\.json|pnpm-lock\.yaml|CHANGELOG[^/]*|LICENSE[^/]*))$/i
const JS = [
  ['function', /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][\w$]*)/],
  ['class', /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/],
  ['export', /^\s*export\s+(?:declare\s+)?(?:const\s+enum|const|let|var|enum|type|interface)\s+([A-Za-z_$][\w$]*)/],
  ['method', /^\s+(?:(?:public|private|protected|static|async|readonly)\s+)*(?:[gs]et\s+)?#?([A-Za-z_$][\w$]*)\s*\([^;=]*\)\s*(?::[^={]+)?\{\s*$/],
]
const JVM = [
  ['type', /^\s*(?:[a-z]+\s+)*(?:class|interface|enum|record|object|trait)\s+([A-Za-z_]\w*)/],
  ['method', /^\s*(?:(?:public|private|protected|internal|static|final|suspend|inline|async|virtual|sealed|abstract|synchronized)\s+)*fun\s+(?:<[^>]+>\s*)?(?:[\w<>?]+\.)?([A-Za-z_]\w*)\s*\(/],
  ['method', /^\s*(?:(?:public|private|protected|internal|static|final|async|virtual|synchronized)\s+)+[\w<>[\],.? ]+\s+([A-Za-z_]\w*)\s*\([^;]*$/],
]
const PATTERNS = {
  js: JS, jvm: JVM,
  php: [
    ['type', /^\s*(?:(?:abstract|final|readonly)\s+)*(?:class|interface|trait|enum)\s+([A-Za-z_]\w*)/],
    ['method', /^\s*(?:(?:public|private|protected|static|final|abstract)\s+)*function\s+&?([A-Za-z_]\w*)/],
    ['const', /^\s*(?:(?:public|private|protected|final)\s+)*const\s+(?:\w+\s+)?([A-Za-z_]\w*)\s*=/],
  ],
  py: [['function', /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/], ['class', /^\s*class\s+([A-Za-z_]\w*)/], ['const', /^([A-Z][A-Z0-9_]+)\s*(?::[^=]+)?=/]],
  rb: [['method', /^\s*def\s+(?:self\.)?([A-Za-z_]\w*)/], ['type', /^\s*(?:class|module)\s+([A-Z]\w*)/]],
  go: [['function', /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/], ['type', /^type\s+([A-Za-z_]\w*)/]],
  rs: [['function', /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:(?:const|async|unsafe)\s+)*fn\s+([A-Za-z_]\w*)/], ['type', /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|type|const|static)\s+(?:mut\s+)?([A-Za-z_]\w*)/]],
  swift: [['function', /^\s*(?:[a-z]+(?:\([a-z]+\))?\s+)*func\s+([A-Za-z_]\w*)/], ['type', /^\s*(?:[a-z]+\s+)*(?:class|struct|enum|protocol|actor)\s+([A-Z]\w*)/], ['property', /^\s*(?:(?:public|private|static|lazy|fileprivate|internal)\s+)*(?:let|var)\s+([A-Za-z_]\w*)/]],
  sh: [['function', /^\s*(?:function\s+)?([A-Za-z_]\w*)\s*\(\)\s*\{/]],
  ex: [['function', /^\s*defp?\s+([a-z_]\w*)/]],
}
const LANG = {
  ts: 'js', tsx: 'js', mts: 'js', cts: 'js', js: 'js', jsx: 'js', mjs: 'js', cjs: 'js', vue: 'js', svelte: 'js', astro: 'js',
  java: 'jvm', kt: 'jvm', kts: 'jvm', cs: 'jvm', scala: 'jvm', php: 'php', py: 'py', rb: 'rb', go: 'go', rs: 'rs', swift: 'swift',
  sh: 'sh', bash: 'sh', ex: 'ex', exs: 'ex',
}
const KEYWORD = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'constructor', 'with', 'else', 'do', 'try', 'main', 'init', 'new', 'default'])
/** Attributes that do not mean "something calls this by itself". */
const PLAIN_ATTRIBUTE = /^\s*(?:@(?:staticmethod|classmethod|property|discardableResult|MainActor|Composable|VisibleForTesting|visibleForTesting|Deprecated|Suppress\w*|JvmStatic|Nullable|NonNull|available|cached_property|dataclass|lru_cache|cache|abstractmethod)\b|#!?\[(?:derive|inline|must_use|allow|cfg|serde|doc|deprecated|non_exhaustive|repr|instrument))/

/** Without comments, so a name in a comment is not a use. Block comments only at the start of a line: `src/**` is a glob. */
export function stripComments(text, lang) {
  if (['py', 'rb', 'sh', 'ex'].includes(lang)) return text.replace(/^\s*#(?!\[).*$/gm, '')
  if (!lang) return text
  return text.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, m => m.replace(/[^\n]/g, '')).replace(/(^|\s)\/\/.*$/gm, '$1')
}

/** Declarations of one file: {name, kind, line}. Overrides and names a framework registers are left out. */
export function declarations(text, lang) {
  const out = []
  const lines = text.split('\n')
  let traitImpl = null // the indent of the `impl Trait for` block we are in
  lines.forEach((line, i) => {
    if (lang === 'rs') {
      const impl = line.match(/^(\s*)(?:unsafe\s+)?impl\b.*\sfor\s/)
      if (impl && !/}\s*$/.test(line)) traitImpl = impl[1]
      else if (traitImpl !== null && line.startsWith(traitImpl + '}')) traitImpl = null
    }
    if (line.length > 400) return
    for (const [kind, re] of PATTERNS[lang]) {
      const m = line.match(re)
      if (!m) continue
      const name = m[1]
      if (KEYWORD.has(name) || name.length < 3 || name.startsWith('__')) break
      if (/\boverride\b/.test(line.slice(0, m.index + m[0].length)) || (traitImpl !== null && kind === 'function')) break
      let above = i - 1
      while (above >= 0 && PLAIN_ATTRIBUTE.test(lines[above])) above--
      if (/^\s*(@\w|#\[)/.test(lines[above] || '') || /^\s*@(?!MainActor|discardableResult)\w/.test(line)) break
      out.push({ name, kind, line: i + 1 })
      break
    }
  })
  return out
}

const kebab = s => s.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()

export function findDead(root) {
  const files = sourceFiles(root).map(f => f.path)
  const source = new Set(files)
  const list = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 256 << 20 })
  const count = { lib: new Map(), test: new Map() }
  const add = (bucket, text, sign = 1) => {
    for (const [w] of text.matchAll(/[A-Za-z_$][\w$]*/g)) count[bucket].set(w, (count[bucket].get(w) || 0) + sign)
  }
  const hyphened = new Set()
  const declared = []
  let units = 0
  for (const path of new Set(list.split('\n').filter(Boolean))) {
    const abs = join(root, path)
    if (SKIP_TEXT.test(path) || path.startsWith('.claude/') || !existsSync(abs)) continue
    const st = statSync(abs)
    if (!st.isFile() || st.size > 3 << 20) continue
    let text = readFileSync(abs, 'utf8')
    if (text.includes('\0')) continue
    units++
    const lang = LANG[extname(path).slice(1).toLowerCase()]
    text = stripComments(text, lang)
    let inline = ''
    if (lang === 'rs') {
      const at = text.search(/#\[cfg\(test\)\]\s*(pub )?mod \w+/)
      if (at >= 0) { inline = text.slice(at); text = text.slice(0, at) }
    }
    add(isTest(path) ? 'test' : 'lib', text)
    if (inline) add('test', inline)
    for (const [w] of text.matchAll(/[a-z][a-z0-9]*(?:-[a-z0-9]+)+/g)) hyphened.add(w)
    if (source.has(path) && lang) for (const d of declarations(text, lang)) declared.push({ ...d, file: path, lang })
  }
  const times = new Map()
  for (const d of declared) times.set(d.name, (times.get(d.name) || 0) + 1)
  const rows = []
  for (const d of declared) {
    // Declared in many places and used in none: an interface a framework calls.
    if (times.get(d.name) > 3 || count.lib.get(d.name) > times.get(d.name)) continue
    if (d.lang === 'php') {
      // Found by folder, not by name.
      if (d.kind === 'type' && /(^|\/)(Commands|Listeners|Observers|Policies|factories|migrations|seeders)\//.test(d.file)) continue
      // Eloquent: scopeActive() is called active(), getFullNameAttribute() is full_name.
      const magic = d.name.match(/^scope([A-Z]\w*)$/)?.[1] || d.name.match(/^[gs]et(\w+)Attribute$/)?.[1]
      const called = magic && [magic[0].toLowerCase() + magic.slice(1), kebab(magic).replace(/-/g, '_')]
      if (called?.some(n => count.lib.get(n))) continue
    }
    const testRefs = count.test.get(d.name) || 0
    rows.push({ verdict: testRefs ? 'test-only' : 'unused', kind: d.kind, name: d.name, file: d.file, line: d.line, testRefs })
  }
  // Components and modules nobody imports. Routed by path: pages, routes, app.
  for (const path of files) {
    if (!/\.(vue|svelte|astro|tsx|jsx)$/.test(path) || /(^|\/)(pages|routes|app|layouts)\//i.test(path)) continue
    const name = basename(path).replace(/\..*$/, '')
    if (!/^[A-Z]\w+$/.test(name)) continue
    if ((count.lib.get(name) || 0) > (times.get(name) || 0) || hyphened.has(kebab(name))) continue
    if (rows.some(r => r.file === path && r.name === name)) continue
    const testRefs = count.test.get(name) || 0
    rows.push({ verdict: 'file-unreferenced', kind: 'file', name, file: path, line: 1, testRefs })
  }
  rows.sort((a, b) => `${a.verdict}${a.file}`.localeCompare(`${b.verdict}${b.file}`) || a.line - b.line)
  const counts = {}
  for (const r of rows) counts[r.verdict] = (counts[r.verdict] || 0) + 1
  return { method: 'word-count', units, declarations: declared.length, counts, unresolvedFiles: [], candidates: rows }
}

function main(argv) {
  const flag = name => argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3)
  const root = flag('repo-root') ? resolve(flag('repo-root')) : findRepoRoot(process.env.CLAUDE_PROJECT_DIR || process.cwd())
  const result = findDead(root)
  const out = flag('out')
  if (!out) return console.log(JSON.stringify(result, null, 1))
  writeFileSync(out, JSON.stringify(result, null, 1) + '\n')
  const { candidates, ...head } = result
  console.log(JSON.stringify({ out, ...head }))
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main(process.argv.slice(2))
