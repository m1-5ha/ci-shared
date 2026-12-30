/** Run: node --test "${CLAUDE_PLUGIN_ROOT}/scripts/diff-impact.test.mjs" */
import { strict as assert } from 'node:assert'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const tool = fileURLToPath(new URL('./diff-impact.mjs', import.meta.url))
const temps = []
after(() => temps.forEach(d => rmSync(d, { recursive: true, force: true })))

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'diff-')); temps.push(dir)
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const write = (path, text) => { mkdirSync(join(dir, path, '..'), { recursive: true }); writeFileSync(join(dir, path), text) }
  git('init', '-q', '-b', 'main')
  for (const [k, v] of [['user.email', 't@t'], ['user.name', 't'], ['commit.gpgsign', 'false'], ['core.hooksPath', '/dev/null']]) git('config', k, v)
  write('src/a.js', 'one\n'); write('src/old.js', 'old\n')
  git('add', '-A'); git('commit', '-qm', 'base')
  const run = (...args) => {
    const out = spawnSync('node', [tool, '--json', ...args], { cwd: dir, encoding: 'utf8' })
    return { status: out.status, ...(out.stdout ? JSON.parse(out.stdout) : {}) }
  }
  return { git, write, run }
}

describe('diff-impact', () => {
  it('reports nothing on a clean main, and works without an index', () => {
    const out = repo().run()
    assert.equal(out.status, 0)
    assert.match(out.noIndex, /no codegraph index/)
    assert.deepEqual(out.changedFiles, [])
  })

  it('covers the commits of the branch, its edits, new files and deletions', () => {
    const { git, write, run } = repo()
    git('checkout', '-qb', 'work')
    write('src/a.js', 'two\n'); git('commit', '-qam', 'committed'); git('rm', '-q', 'src/old.js')
    write('src/new/b.js', 'new\n')
    const out = run()
    assert.deepEqual(out.changedFiles.sort(), ['src/a.js', 'src/new/b.js'])
    assert.deepEqual(out.deletedFiles, ['src/old.js'])
  })

  it('leaves out what main got after the branch started', () => {
    const { git, write, run } = repo()
    git('checkout', '-qb', 'work'); write('src/a.js', 'two\n'); git('commit', '-qam', 'mine')
    git('checkout', '-q', 'main'); write('src/theirs.js', 'x\n'); git('add', '-A'); git('commit', '-qm', 'theirs')
    git('checkout', '-q', 'work')
    assert.deepEqual(run('--base=main').changedFiles, ['src/a.js'])
    assert.deepEqual(run().changedFiles, ['src/a.js'])
  })

  it('does not depend on the git config of the user', () => {
    const { git, write, run } = repo()
    git('config', 'diff.mnemonicPrefix', 'true'); git('config', 'diff.noprefix', 'true')
    write('src/a.js', 'two\n')
    assert.deepEqual(run().changedFiles, ['src/a.js'])
  })

  it('says so when it cannot find the main branch, instead of an empty diff', () => {
    const { git, write, run } = repo()
    git('branch', '-m', 'main', 'trunk'); git('checkout', '-qb', 'work'); write('src/a.js', 'two\n'); git('commit', '-qam', 'mine')
    const out = run()
    assert.deepEqual(out.changedFiles, [])
    assert.match(out.baseFallback, /no main branch/)
    assert.equal(run('--base=trunk').baseFallback, undefined)
    assert.deepEqual(run('--base=trunk').changedFiles, ['src/a.js'])
  })

  it('says so when the clone is too shallow to compare', () => {
    const { git, write, run } = repo()
    git('checkout', '-q', '--orphan', 'work'); write('src/a.js', 'two\n'); git('add', '-A'); git('commit', '-qm', 'no history')
    assert.match(run().baseFallback, /no common commit with main/)
  })
})
