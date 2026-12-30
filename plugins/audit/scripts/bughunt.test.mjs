/** The engine with stub agents. Run: node --test "${CLAUDE_PLUGIN_ROOT}/scripts/bughunt.test.mjs" */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

const src = readFileSync(new URL('../workflows/bughunt.js', import.meta.url), 'utf8').replace(/^export\s+const\s+meta\s*=/m, 'const meta =')
const AsyncFunction = (async () => {}).constructor
const engine = new AsyncFunction('args', 'agent', 'parallel', 'log', 'phase', src)
const parallel = thunks => Promise.all(thunks.map(t => Promise.resolve().then(t).catch(() => null)))
const scanner = key => ({ key, label: key, paths: ['src/**'], categories: [], regressions: [] })
const profile = { stack: 'x', scanners: [scanner('A'), scanner('B')] }
const f = o => ({ severity: 'HIGH', class: 'bug', category: 'race', file: 'src/a.ts', line: 10, symbol: 'run', title: 't', confidence: 0.8, evidence: [], guards_checked: [], novel_category: null, ...o })

/** `scans`: scanner key -> findings, or null for an agent that died. */
async function hunt(scans, args = {}, verdict = () => ({ verdict: 'confirmed', severity: 'HIGH', reason: 'r' })) {
  const agent = async (prompt, opts) => {
    if (opts.label.startsWith('verify:')) return verdict(prompt)
    const findings = scans[opts.label.split(':')[1]]
    return findings === null ? null : { findings: findings || [], leads: [], coverage: {}, regressions: [], profile_gaps: [] }
  }
  return engine({ profile, scopeLabel: 'diff', ...args }, agent, parallel, () => {}, () => {})
}
const titles = out => [...out.shipped, ...out.alsoNoted].map(x => x.title).sort()

describe('dedupe', () => {
  it('keeps two problems one agent found close to each other', async () => {
    const out = await hunt({ A: [f({ title: 'null', symbol: 'a', category: 'null' }), f({ title: 'leak', symbol: 'a', category: 'secret', line: 14 })] })
    assert.deepEqual(titles(out), ['leak', 'null'])
  })

  it('keeps unrelated problems of two agents on neighbouring lines', async () => {
    const out = await hunt({ A: [f({ title: 'null', symbol: 'a', category: 'null' })], B: [f({ title: 'leak', symbol: 'b', category: 'secret', line: 17 })] })
    assert.deepEqual(titles(out), ['leak', 'null'])
  })

  it('keeps files of the same name in two packages apart', async () => {
    const out = await hunt({ A: [f({ title: 'web', file: 'packages/web/src/index.ts' })], B: [f({ title: 'api', file: 'packages/api/src/index.ts' })] })
    assert.deepEqual(titles(out), ['api', 'web'])
  })

  it('sees one symbol however the agent writes it', async () => {
    const out = await hunt({ A: [f({ title: 'one', symbol: 'Sync.push', category: 'race' })], B: [f({ title: 'two', symbol: 'push()', category: 'concurrency' })] })
    assert.equal(titles(out).length, 1)
  })

  it('merges one problem two agents report, and keeps the other wording', async () => {
    const out = await hunt({ A: [f({ title: 'first' })], B: [f({ title: 'second', file: '/repo/src/a.ts', line: 12, confidence: 0.9 })] })
    assert.deepEqual(titles(out), ['second'])
    assert.deepEqual(out.shipped[0].reportedBy, ['A', 'B'])
    assert.match(out.shipped[0].alsoReportedAs[0], /first/)
  })
})

describe('scope and failures', () => {
  it('refuses an empty scope instead of scanning everything', async () => {
    await assert.rejects(hunt({}, { scanners: [] }), /nothing is in scope/)
  })

  it('names the scanners that returned nothing, and unknown keys', async () => {
    const out = await hunt({ A: [], B: null }, { scanners: ['A', 'B', 'Z'] })
    assert.deepEqual(out.failedAgentKeys, ['B'])
    assert.deepEqual(out.scannersRun, ['A'])
    assert.deepEqual(out.unknownScanners, ['Z'])
  })

  it('counts a dead validator and keeps its finding as uncertain', async () => {
    const out = await hunt({ A: [f({ title: 'kept' })] }, {}, () => null)
    assert.equal(out.stats.failedValidators, 1)
    assert.deepEqual(out.alsoNoted.map(x => [x.title, x._verdict]), [['kept', 'uncertain']])
  })
})
