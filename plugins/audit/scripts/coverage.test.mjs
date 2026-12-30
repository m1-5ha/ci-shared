/** Run: node --test "${CLAUDE_PLUGIN_ROOT}/scripts/coverage.test.mjs" */
import { strict as assert } from 'node:assert'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { countLines, deadPaths, globToRegExp, isTest, linesRead, makePlan, sourceFiles, summary, translationCopies } from './coverage.mjs'

const temps = []
after(() => temps.forEach(d => rmSync(d, { recursive: true, force: true })))
const temp = () => { const d = mkdtempSync(join(tmpdir(), 'coverage-')); temps.push(d); return d }
const f = (path, lines, blob = 'b1') => ({ path, lines, blob })
const empty = { files: {} }
const paths = groups => groups.flatMap(g => g.files.map(x => x.path))

describe('globToRegExp', () => {
  it('handles folder, single level and name-only globs', () => {
    assert.ok(globToRegExp('lib/src/**').test('lib/src/a/b.dart'))
    assert.ok(!globToRegExp('lib/*.dart').test('lib/src/b.dart'))
    assert.ok(globToRegExp('*.g.dart').test('lib/src/b.g.dart'))
    assert.ok(!globToRegExp('*.g.dart').test('lib/src/big.dart'))
  })
})

describe('makePlan', () => {
  it('takes changed files first, then unread ones, and skips what is current', () => {
    const coverage = { files: { a: { blob: 'old', at: '2' }, b: { blob: 'b1', at: '1' } } }
    const groups = makePlan([f('a', 50), f('b', 50), f('c', 50), f('d', 50)], coverage, { readers: 1, lines: 100 })
    assert.deepEqual(paths(groups), ['a', 'c'])
    assert.equal(groups[0].files[0].why, 'changed')
  })

  it('starts over with the oldest read when everything is current', () => {
    const coverage = { files: { a: { blob: 'b1', at: '2' }, b: { blob: 'b1', at: '1' } } }
    assert.deepEqual(paths(makePlan([f('a', 80), f('b', 80)], coverage, { readers: 1, lines: 100 })), ['b'])
  })

  it('gives every planned file to one group and balances them', () => {
    const files = Array.from({ length: 40 }, (_, i) => f(`f${String(i).padStart(2, '0')}`, 100 + (i % 7) * 60))
    const groups = makePlan(files, empty, { readers: 4, lines: 3000 })
    assert.equal(new Set(paths(groups)).size, paths(groups).length)
    assert.ok(groups.length <= 4)
    const sizes = groups.map(g => g.lines)
    assert.ok(Math.max(...sizes) - Math.min(...sizes) < 1000, sizes.join())
  })

  it('still plans a file larger than the whole budget', () => {
    assert.deepEqual(paths(makePlan([f('huge', 9999)], empty, { readers: 1, lines: 100 })), ['huge'])
  })
})

describe('record', () => {
  function repo() {
    const dir = temp()
    const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' })
    mkdirSync(join(dir, 'lib/new_topic'), { recursive: true })
    writeFileSync(join(dir, 'pubspec.yaml'), 'name: x\n')
    writeFileSync(join(dir, 'lib/a.dart'), 'x\n'.repeat(99))
    writeFileSync(join(dir, 'lib/b.dart'), 'y\n'.repeat(99))
    writeFileSync(join(dir, 'lib/b.g.dart'), 'z\n')
    git('init', '-q'); git('add', '-A')
    writeFileSync(join(dir, 'lib/new_topic/c.dart'), 'w\n') // untracked, a new folder
    return dir
  }
  const cli = (dir, ...a) => JSON.parse(execFileSync('node', [fileURLToPath(new URL('./coverage.mjs', import.meta.url)), ...a, `--repo-root=${dir}`], { encoding: 'utf8' }))
  let id = 0
  const read = (path, start, count) => {
    const text = Array.from({ length: count }, (_, i) => `${start + i}\tcode`).join('\n')
    id++
    return [
      { message: { content: [{ type: 'tool_use', id: `t${id}`, name: 'Read', input: { file_path: path } }] } },
      { message: { content: [{ type: 'tool_result', tool_use_id: `t${id}`, content: text }] } },
    ].map(o => JSON.stringify(o)).join('\n')
  }

  it('sees new files and folders without any profile, and skips generated ones', () => {
    assert.deepEqual(sourceFiles(repo()).map(x => x.path), ['lib/a.dart', 'lib/b.dart', 'lib/new_topic/c.dart'])
  })

  it('records only files a transcript shows were read whole', () => {
    const dir = repo(); const logs = temp(); const plan = join(logs, 'plan.json')
    cli(dir, 'plan', `--out=${plan}`)
    writeFileSync(join(logs, 'agent.jsonl'), [
      read(join(dir, 'lib/a.dart'), 1, 60), read(join(dir, 'lib/a.dart'), 61, 40), read(join(dir, 'lib/b.dart'), 1, 50),
    ].join('\n'))
    const out = cli(dir, 'record', `--plan=${plan}`, `--transcripts=${logs}`, '--source=t')
    assert.equal(out.recordedFiles, 1)
    assert.deepEqual(out.notReadInFull.map(x => [x.path, x.readPercent]), [['lib/b.dart', 51], ['lib/new_topic/c.dart', 0]])
    assert.match(out.scope, /^sweep-/)
    const state = JSON.parse(readFileSync(join(dir, '.claude/audit/coverage.json'), 'utf8'))
    assert.deepEqual(Object.keys(state.files), ['lib/a.dart'])
    writeFileSync(join(dir, 'lib/a.dart'), 'changed\n')
    assert.equal(summary(sourceFiles(dir), state).changedLines, 1)
  })

  it('does not count a range twice', () => {
    const logs = temp(); const log = join(logs, 'a.jsonl')
    writeFileSync(log, [read(join(logs, 'lib/a.dart'), 1, 10), read(join(logs, 'lib/a.dart'), 5, 10)].join('\n'))
    assert.equal(linesRead([log], ['lib/a.dart'], logs).get('lib/a.dart').size, 14)
  })

  it('ignores the same relative path read in another project', () => {
    const logs = temp(); const log = join(logs, 'a.jsonl')
    writeFileSync(log, read('/other/project/lib/a.dart', 1, 10))
    assert.equal(linesRead([log], ['lib/a.dart'], logs).get('lib/a.dart').size, 0)
  })
})

describe('any stack', () => {
  it('knows tests that sit next to the code', () => {
    for (const p of ['src/a.test.ts', 'src/a.spec.tsx', 'pkg/a_test.go', 'src/test_a.py', 'app/FooTest.php', 'src/a.stories.tsx', 'ios/AppTests/A.swift', 'conftest.py']) assert.ok(isTest(p), p)
    for (const p of ['src/latest.ts', 'src/contest.py', 'src/testimony.ts', 'app/Contest.php', 'src/spectrum.go']) assert.ok(!isTest(p), p)
  })

  it('keeps one language of a set of translations, and leaves other two-letter names alone', () => {
    const copies = translationCopies(['i18n/en.ts', 'i18n/fr.ts', 'i18n/zh-CN.ts', 'i18n/index.ts', 'lang/en/a.php', 'lang/de/a.php', 'lang/it/a.php', 'states/ca.ts', 'states/ny.ts', 'states/tx.ts'])
    assert.deepEqual([...copies], ['i18n/fr.ts', 'i18n/zh-CN.ts', 'lang/de/a.php', 'lang/it/a.php'])
  })

  it('without a profile plans the whole repo, minus vendored, generated and minified files', () => {
    const dir = temp(); const skipped = {}
    const put = (p, text) => { mkdirSync(join(dir, p, '..'), { recursive: true }); writeFileSync(join(dir, p), text) }
    execFileSync('git', ['init', '-q'], { cwd: dir })
    put('package.json', '{}'); put('src/a.ts', 'export const a = 1\n'); put('api/b.ts', 'export const b = 1\n')
    put('vendor/x.php', '<?php\n'); put('api/client.ts', '// Code generated by tool. DO NOT EDIT.\nx\n')
    put('src/bundle.js', 'x'.repeat(5000)); put('scripts/deploy.sh', 'echo hi\n')
    assert.deepEqual(sourceFiles(dir, { skipped }).map(f => f.path), ['api/b.ts', 'scripts/deploy.sh', 'src/a.ts'])
    assert.deepEqual(Object.keys(skipped).sort(), ['generated', 'minified or data'])
  })
})

describe('scope', () => {
  const repo = () => {
    const dir = temp()
    execFileSync('git', ['init', '-q'], { cwd: dir })
    mkdirSync(join(dir, 'src')); mkdirSync(join(dir, '.claude/audit'), { recursive: true })
    writeFileSync(join(dir, 'src/a.ts'), 'export const a = 1\n')
    return dir
  }

  it('plans nothing for an empty --paths, never the whole repo', () => {
    const dir = repo()
    const tool = fileURLToPath(new URL('./coverage.mjs', import.meta.url))
    const run = (...args) => spawnSync('node', [tool, 'plan', '--all', `--out=${join(dir, 'plan.json')}`, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: dir } })
    assert.equal(run('--paths=').status, 1)
    assert.equal(run('--paths=src/a.ts').status, 0)
  })

  it('names scanner paths that match no file', () => {
    const dir = repo()
    writeFileSync(join(dir, '.claude/audit/profile.md'), '---\nstack: x\n---\n\n## scanner: A — a\npaths: src/**, old/**\n')
    assert.deepEqual(deadPaths(dir), [{ scanner: 'A', path: 'old/**' }])
  })
})

describe('countLines', () => {
  it('counts what Read numbers', () => {
    assert.equal(countLines('a\nb\n'), 2)
    assert.equal(countLines('a\nb'), 2)
    assert.equal(countLines(''), 0)
  })
})
