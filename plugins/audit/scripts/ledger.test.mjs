/**
 * Tests for the audit findings ledger.
 *
 * Run: node --test "${CLAUDE_PLUGIN_ROOT}/scripts/ledger.test.mjs"
 *
 * These cover the behaviours the whole design rests on: a dismissed finding
 * never comes back, a fixed finding that reappears is flagged as a regression
 * rather than swallowed, and fingerprints survive the code moving.
 */

import { strict as assert } from 'node:assert'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import { execFileSync } from 'node:child_process'

import {
  backfillFromRuns,
  landPending,
  extractFindings,
  extractSymbol,
  fingerprint,
  loadLedger,
  matchEntry,
  saveLedger,
  normaliseCategory,
  normalisePath,
  queryEntries,
  recordRun,
  repairPaths,
  setState,
  suppressionPrompt,
  suppressions,
  symbolOf,
} from './ledger.mjs'

const temps = []

/** A throwaway repo root with a `.git` marker. */
function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-test-'))
  mkdirSync(join(dir, '.git'), { recursive: true })
  temps.push(dir)
  return dir
}

function finding(overrides = {}) {
  return {
    severity: 'HIGH',
    category: 'race-condition',
    file: 'lib/src/orders/order_store.dart',
    line: 1820,
    code_path: 'OrderStore.advance() -> ItemLoader.load() -> _claimSlot()',
    title: 'Slot claimed after await',
    problem: 'x',
    reproduction: 'y',
    suggested_fix: 'z',
    evidence: [],
    disproved_alternatives: [],
    confidence: 0.9,
    novel_category: null,
    ...overrides,
  }
}

after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
})

describe('normalisation', () => {
  it('strips a repo-root prefix', () => {
    assert.equal(
      normalisePath('/home/user/Proj/lib/src/a.dart', '/home/user/Proj'),
      'lib/src/a.dart',
    )
  })

  it('reduces an absolute path from a foreign checkout to the source root', () => {
    assert.equal(
      normalisePath('/home/someone/work/OtherClone/lib/src/a.dart', '/home/user/Proj'),
      'lib/src/a.dart',
    )
  })

  it('keeps the folder of a package, and does not mix up a sibling checkout', () => {
    assert.equal(normalisePath('core/src/lib.rs', '/repo'), 'core/src/lib.rs')
    assert.equal(normalisePath('/repo/core/src/lib.rs', '/repo'), 'core/src/lib.rs')
    const repo = makeRepo()
    mkdirSync(join(repo, 'core/src'), { recursive: true }); writeFileSync(join(repo, 'core/src/lib.rs'), 'x')
    assert.equal(normalisePath(`${repo}-worktree/core/src/lib.rs`, repo), 'core/src/lib.rs')
  })

  it('leaves an already-relative path alone', () => {
    assert.equal(normalisePath('lib/src/a.dart', '/repo'), 'lib/src/a.dart')
    assert.equal(normalisePath('./lib/src/a.dart', '/repo'), 'lib/src/a.dart')
  })

  it('normalises category labels', () => {
    assert.equal(normaliseCategory('Race Condition'), 'race-condition')
    assert.equal(normaliseCategory('memory-leak/OOM'), 'memory-leak-oom')
    assert.equal(normaliseCategory(''), 'unspecified')
    assert.equal(normaliseCategory(undefined), 'unspecified')
  })

  it('extracts the innermost called symbol', () => {
    assert.equal(extractSymbol('A.load() -> B.decode() -> _writeSlot()'), '_writeslot')
    assert.equal(extractSymbol('OrderStore.advance()'), 'advance')
    assert.equal(extractSymbol('just.a.dotted.path'), 'path')
    assert.equal(extractSymbol(''), '')
    assert.equal(extractSymbol(undefined), '')
  })
})

describe('symbolOf', () => {
  it('prefers an explicit symbol over a traced call path', () => {
    assert.equal(
      symbolOf({ symbol: 'ItemLoader.prepareNext', code_path: 'A.a() -> _other()' }),
      'preparenext',
    )
  })

  it('normalises an explicit symbol the same way as a parsed one', () => {
    assert.equal(symbolOf({ symbol: '_evictIfNeeded()' }), '_evictifneeded')
    assert.equal(symbolOf({ symbol: 'ItemCache._evictIfNeeded' }), '_evictifneeded')
    assert.equal(symbolOf({ symbol: '  put  ' }), 'put')
  })

  it('falls back to the call path when no explicit symbol is given', () => {
    assert.equal(symbolOf({ code_path: 'A.load() -> _writeSlot()' }), '_writeslot')
  })

  it('returns empty when a finding carries neither', () => {
    assert.equal(symbolOf({ file: 'lib/a.dart', line: 3 }), '')
    assert.equal(symbolOf({}), '')
    assert.equal(symbolOf(undefined), '')
  })

  it('gives a maintenance finding the same identity as a bug-hunt one at the same site', () => {
    // The two commands describe the same code differently. They must still
    // collide, or a maintenance dismissal would not suppress a quality re-report.
    const viaSymbol = fingerprint(
      { file: 'lib/a.dart', category: 'thin-wrapper', symbol: 'Foo.bar' },
      '/repo',
    )
    const viaCodePath = fingerprint(
      { file: 'lib/a.dart', category: 'thin-wrapper', code_path: 'Caller.x() -> Foo.bar()' },
      '/repo',
    )
    assert.equal(viaSymbol, viaCodePath)
  })
})

describe('fingerprint', () => {
  it('is stable when only the line number moves', () => {
    const a = fingerprint(finding({ line: 1820 }), '/repo')
    const b = fingerprint(finding({ line: 2400 }), '/repo')
    assert.equal(a, b)
  })

  it('is stable when the title is re-worded', () => {
    const a = fingerprint(finding({ title: 'Slot claimed after await' }), '/repo')
    const b = fingerprint(finding({ title: 'The slot is claimed asynchronously' }), '/repo')
    assert.equal(a, b)
  })

  it('differs across files', () => {
    const a = fingerprint(finding(), '/repo')
    const b = fingerprint(finding({ file: 'lib/src/core/item_cache.dart' }), '/repo')
    assert.notEqual(a, b)
  })

  it('differs across categories in the same file', () => {
    const a = fingerprint(finding({ category: 'race-condition' }), '/repo')
    const b = fingerprint(finding({ category: 'memory-leak' }), '/repo')
    assert.notEqual(a, b)
  })

  it('matches an absolute path against a relative one', () => {
    const a = fingerprint(finding({ file: 'lib/src/orders/order_store.dart' }), '/repo')
    const b = fingerprint(
      finding({ file: '/home/someone/work/OtherClone/lib/src/orders/order_store.dart' }),
      '/repo',
    )
    assert.equal(a, b)
  })
})

describe('matchEntry', () => {
  const entry = {
    fingerprint: fingerprint(finding(), '/repo'),
    file: 'lib/src/orders/order_store.dart',
    line: 1820,
    symbol: '_claimslot',
    category: 'race-condition',
    state: 'dismissed',
  }

  it('matches exactly on an identical fingerprint', () => {
    const m = matchEntry(finding({ line: 9999 }), entry, '/repo')
    assert.equal(m.strength, 'exact')
  })

  it('matches on symbol when the category label drifted', () => {
    const m = matchEntry(finding({ category: 'concurrency', line: 4000 }), entry, '/repo')
    assert.equal(m.strength, 'symbol')
  })

  it('refuses to merge two different symbols even at the same line', () => {
    // The dangerous direction: a real second bug inheriting the first one's
    // dismissal. A differing symbol is decisive, proximity does not override it.
    const m = matchEntry(finding({ code_path: 'other.path() -> _releaseSlot()', line: 1820 }), entry, '/repo')
    assert.equal(m, null)
  })

  it('falls back to proximity only when a traced call path is missing', () => {
    const noPath = { file: 'lib/src/orders/order_store.dart', line: 1830, category: 'race-condition' }
    const m = matchEntry(noPath, entry, '/repo')
    assert.equal(m.strength, 'near')
  })

  it('does not match on proximity beyond the window', () => {
    const noPath = { file: 'lib/src/orders/order_store.dart', line: 3000, category: 'race-condition' }
    assert.equal(matchEntry(noPath, entry, '/repo'), null)
  })

  it('does not match a different file', () => {
    const m = matchEntry(finding({ file: 'lib/src/other.dart' }), entry, '/repo')
    assert.equal(m, null)
  })

  it('does not match a distant line with a different symbol and category', () => {
    const m = matchEntry(
      finding({ category: 'memory-leak', code_path: 'other.thing()', line: 9000 }),
      entry,
      '/repo',
    )
    assert.equal(m, null)
  })
})

describe('extractFindings', () => {
  it('reads a workflow result and tags the tiers', () => {
    const out = extractFindings({
      shipped: [finding({ title: 'a' })],
      alsoNoted: [{ file: 'lib/b.dart', line: 4, title: 'b', severity: 'MEDIUM' }],
    })
    assert.equal(out.length, 2)
    assert.equal(out[0]._tier, 'shipped')
    assert.equal(out[1]._tier, 'also-noted')
  })

  it('reads a bare array and a generic findings key', () => {
    assert.equal(extractFindings([finding()]).length, 1)
    assert.equal(extractFindings({ findings: [finding()] }).length, 1)
  })

  it('tolerates junk', () => {
    assert.deepEqual(extractFindings(null), [])
    assert.deepEqual(extractFindings('nope'), [])
    assert.deepEqual(extractFindings({}), [])
  })
})

describe('recordRun', () => {
  it('records a first sighting as new', () => {
    const repo = makeRepo()
    const out = recordRun(repo, { shipped: [finding()] }, { source: 'debug-code-bugs' })
    assert.equal(out.new.length, 1)
    assert.equal(out.repeat.length, 0)
    assert.equal(loadLedger(repo).entries[0].state, 'new')
    assert.equal(loadLedger(repo).entries[0].seenCount, 1)
  })

  it('counts a second sighting as a repeat, not a duplicate entry', () => {
    const repo = makeRepo()
    recordRun(repo, { shipped: [finding()] }, { source: 's' })
    const out = recordRun(repo, { shipped: [finding({ line: 1825 })] }, { source: 's' })
    assert.equal(out.new.length, 0)
    assert.equal(out.repeat.length, 1)
    const entries = loadLedger(repo).entries
    assert.equal(entries.length, 1)
    assert.equal(entries[0].seenCount, 2)
    assert.equal(entries[0].line, 1825, 'entry tracks the newest location')
  })

  it('suppresses a dismissed finding on the next run', () => {
    const repo = makeRepo()
    const first = recordRun(repo, { shipped: [finding()] }, { source: 's' })
    setState(repo, [first.new[0].fingerprint], 'dismissed', 'intended by design')

    const out = recordRun(repo, { shipped: [finding()] }, { source: 's' })
    assert.equal(out.new.length, 0)
    assert.equal(out.repeat.length, 0)
    assert.equal(out.suppressed.length, 1)
    assert.equal(out.suppressed[0].dismissalNote, 'intended by design')
    assert.equal(out.suppressed[0].matchStrength, 'exact')
  })

  it('suppresses a re-worded variant of a dismissed finding', () => {
    const repo = makeRepo()
    const first = recordRun(repo, { shipped: [finding()] }, { source: 's' })
    setState(repo, [first.new[0].fingerprint], 'wontfix', 'accepted risk')

    const reworded = finding({
      title: 'Completely different wording for the same defect',
      category: 'concurrency',
      line: 1840,
    })
    const out = recordRun(repo, { shipped: [reworded] }, { source: 's' })
    assert.equal(out.suppressed.length, 1)
    assert.equal(out.suppressed[0].matchStrength, 'symbol')
    assert.equal(out.new.length, 0)
  })

  it('flags a reappearing fixed finding as a regression instead of suppressing it', () => {
    const repo = makeRepo()
    const first = recordRun(repo, { shipped: [finding()] }, { source: 's' })
    setState(repo, [first.new[0].fingerprint], 'fixed', 'patched in #123')

    const out = recordRun(repo, { shipped: [finding()] }, { source: 's' })
    assert.equal(out.regression.length, 1, 'a fix that came undone must be reported')
    assert.equal(out.suppressed.length, 0)
    const entry = loadLedger(repo).entries[0]
    assert.equal(entry.state, 'new', 'a regression reopens the entry')
    assert.ok(entry.regressionOf.length >= 1)
  })

  it('collapses duplicates reported inside a single run', () => {
    const repo = makeRepo()
    const out = recordRun(
      repo,
      { shipped: [finding({ confidence: 0.8 }), finding({ confidence: 0.95, line: 1822 })] },
      { source: 's' },
    )
    assert.equal(out.new.length, 1)
    assert.equal(loadLedger(repo).entries.length, 1)
  })

  it('keeps distinct findings in the same file apart', () => {
    const repo = makeRepo()
    const out = recordRun(
      repo,
      {
        shipped: [
          finding({ category: 'race-condition', code_path: 'A.a() -> _claimSlot()', line: 100 }),
          finding({ category: 'memory-leak', code_path: 'B.b() -> _retainBuffer()', line: 900 }),
        ],
      },
      { source: 's' },
    )
    assert.equal(out.new.length, 2)
  })

  it('keeps three same-file same-category bugs apart when their symbols differ', () => {
    // Regression guard: an early version merged these on line proximity, which
    // would let one dismissal silently bury two unrelated bugs.
    const repo = makeRepo()
    const out = recordRun(
      repo,
      {
        shipped: [
          finding({ code_path: 'a() -> _claimSlot()' }),
          finding({ code_path: 'b() -> _releaseSlot()' }),
          finding({ code_path: 'c() -> _swapSlot()' }),
        ],
      },
      { source: 's' },
    )
    assert.equal(out.new.length, 3)
    assert.equal(loadLedger(repo).entries.length, 3)
  })

  it('archives the run so it can be replayed', () => {
    const repo = makeRepo()
    const out = recordRun(repo, { shipped: [finding()] }, { source: 'debug-code-bugs', scope: 'diff' })
    assert.ok(out.runId.includes('debug-code-bugs'))
    assert.equal(out.scope, 'diff')
  })
})

describe('queries', () => {
  it('filters by state and severity', () => {
    const repo = makeRepo()
    recordRun(
      repo,
      {
        shipped: [
          finding({ severity: 'CRITICAL', category: 'race-condition', code_path: 'a() -> x()' }),
          finding({ severity: 'MEDIUM', category: 'memory-leak', code_path: 'b() -> y()' }),
        ],
      },
      { source: 's' },
    )
    assert.equal(queryEntries(repo, { state: 'new' }).length, 2)
    assert.equal(queryEntries(repo, { severity: 'CRITICAL' }).length, 1)
    assert.equal(queryEntries(repo, { state: 'dismissed' }).length, 0)
    assert.equal(queryEntries(repo, { severity: 'CRITICAL,MEDIUM' }).length, 2)
  })

  it('reports only dismissing states as suppressions', () => {
    const repo = makeRepo()
    const out = recordRun(
      repo,
      {
        shipped: [
          finding({ code_path: 'a() -> x()' }),
          finding({ code_path: 'b() -> y()' }),
          finding({ code_path: 'c() -> z()' }),
        ],
      },
      { source: 's' },
    )
    setState(repo, [out.new[0].fingerprint], 'dismissed', 'no')
    setState(repo, [out.new[1].fingerprint], 'fixed', 'done')
    setState(repo, [out.new[2].fingerprint], 'confirmed', 'real')
    const s = suppressions(repo)
    assert.equal(s.length, 1)
    assert.equal(s[0].state, 'dismissed')
  })

  it('accepts a fingerprint prefix and reports unknown ones', () => {
    const repo = makeRepo()
    const out = recordRun(repo, { shipped: [finding()] }, { source: 's' })
    const full = out.new[0].fingerprint
    const res = setState(repo, [full.slice(0, 6), 'deadbeef'], 'confirmed', 'yes')
    assert.equal(res.changed.length, 1)
    assert.deepEqual(res.missing, ['deadbeef'])
  })

  it('rejects an unknown state', () => {
    const repo = makeRepo()
    assert.throws(() => setState(repo, ['abc'], 'bogus', ''), /Unknown state/)
  })
})

describe('enrichment on re-sighting', () => {
  it('fills metadata an older entry never had', () => {
    const repo = makeRepo()
    // First run: the producing command did not emit effort yet.
    const first = recordRun(repo, { shipped: [finding()] }, { source: 's' })
    assert.equal(loadLedger(repo).entries[0].effort, undefined)

    // Second run: same finding, now carrying the newer fields.
    const out = recordRun(
      repo,
      { shipped: [finding({ effort: 'trivial', lines_saved: 45, related_files: ['lib/b.dart'] })] },
      { source: 's' },
    )
    const entry = loadLedger(repo).entries[0]
    assert.equal(entry.effort, 'trivial')
    assert.equal(entry.lines_saved, 45)
    assert.deepEqual(entry.related_files, ['lib/b.dart'])
    assert.equal(out.enriched.length, 1)
    assert.ok(out.enriched[0].fields.includes('effort'))
  })

  it('enriches a suppressed finding too, without reviving it', () => {
    const repo = makeRepo()
    const first = recordRun(repo, { shipped: [finding()] }, { source: 's' })
    setState(repo, [first.new[0].fingerprint], 'dismissed', 'by design')

    const out = recordRun(repo, { shipped: [finding({ effort: 'moderate' })] }, { source: 's' })
    assert.equal(out.suppressed.length, 1)
    assert.equal(out.new.length, 0)
    const entry = loadLedger(repo).entries[0]
    assert.equal(entry.effort, 'moderate')
    assert.equal(entry.state, 'dismissed', 'enrichment must not change the verdict')
    assert.equal(entry.note, 'by design', 'enrichment must not clobber the reason')
  })

  it('never touches identity inputs, so fingerprints stay stable', () => {
    const repo = makeRepo()
    const first = recordRun(repo, { shipped: [finding()] }, { source: 's' })
    const before = loadLedger(repo).entries[0]

    recordRun(repo, { shipped: [finding({ effort: 'trivial' })] }, { source: 's' })
    const after = loadLedger(repo).entries[0]
    assert.equal(after.fingerprint, before.fingerprint)
    assert.equal(after.category, before.category)
    assert.equal(after.symbol, before.symbol)
    assert.equal(after.file, before.file)
  })

  it('refreshes a re-worded title so the entry describes current reality', () => {
    const repo = makeRepo()
    recordRun(repo, { shipped: [finding({ title: 'Old wording' })] }, { source: 's' })
    recordRun(repo, { shipped: [finding({ title: 'Clearer wording' })] }, { source: 's' })
    assert.equal(loadLedger(repo).entries[0].title, 'Clearer wording')
  })

  it('reports nothing enriched when a repeat carries no new information', () => {
    const repo = makeRepo()
    recordRun(repo, { shipped: [finding({ effort: 'trivial' })] }, { source: 's' })
    const out = recordRun(repo, { shipped: [finding({ effort: 'trivial' })] }, { source: 's' })
    assert.equal(out.enriched.length, 0)
    assert.equal(out.repeat.length, 1)
  })
})

describe('backfillFromRuns', () => {
  it('recovers fields from archives without re-running the audit', () => {
    const repo = makeRepo()
    // A run whose payload carried effort, recorded by a ledger that dropped it.
    const rich = finding({ effort: 'trivial', lines_saved: 45 })
    recordRun(repo, { shipped: [rich] }, { source: 'debug-code-simplify' })
    // Simulate the pre-enrichment state: strip what the old ledger never stored.
    const data = loadLedger(repo)
    delete data.entries[0].effort
    delete data.entries[0].lines_saved
    saveLedger(repo, data)
    assert.equal(loadLedger(repo).entries[0].effort, undefined)

    const out = backfillFromRuns(repo)
    assert.equal(out.runsReplayed, 1)
    assert.equal(out.entriesEnriched, 1)
    assert.equal(loadLedger(repo).entries[0].effort, 'trivial')
    assert.equal(loadLedger(repo).entries[0].lines_saved, 45)
  })

  it('writes nothing on a dry run', () => {
    const repo = makeRepo()
    recordRun(repo, { shipped: [finding({ effort: 'trivial' })] }, { source: 's' })
    const data = loadLedger(repo)
    delete data.entries[0].effort
    saveLedger(repo, data)

    const out = backfillFromRuns(repo, { dryRun: true })
    assert.equal(out.entriesEnriched, 1, 'still reports what it would do')
    assert.equal(loadLedger(repo).entries[0].effort, undefined, 'but changes nothing')
  })

  it('never resurrects a finding that has no entry', () => {
    const repo = makeRepo()
    const first = recordRun(repo, { shipped: [finding()] }, { source: 's' })
    // Drop the entry, keeping the archive.
    saveLedger(repo, { entries: [] })

    const out = backfillFromRuns(repo)
    assert.equal(out.unmatched, 1)
    assert.equal(loadLedger(repo).entries.length, 0, 'backfill enriches, it does not add')
  })

  it('leaves states and notes alone', () => {
    const repo = makeRepo()
    const first = recordRun(repo, { shipped: [finding({ effort: 'trivial' })] }, { source: 's' })
    setState(repo, [first.new[0].fingerprint], 'dismissed', 'human reason')
    backfillFromRuns(repo)
    const entry = loadLedger(repo).entries[0]
    assert.equal(entry.state, 'dismissed')
    assert.equal(entry.note, 'human reason')
  })

  it('is a no-op when there are no archives', () => {
    const repo = makeRepo()
    const out = backfillFromRuns(repo)
    assert.equal(out.runsReplayed, 0)
    assert.equal(out.entriesEnriched, 0)
  })
})

describe('effort filter', () => {
  it('selects by effort tier', () => {
    const repo = makeRepo()
    recordRun(
      repo,
      {
        shipped: [
          finding({ code_path: 'a() -> x()', effort: 'trivial' }),
          finding({ code_path: 'b() -> y()', effort: 'moderate' }),
          finding({ code_path: 'c() -> z()', effort: 'significant' }),
        ],
      },
      { source: 's' },
    )
    assert.equal(queryEntries(repo, { effort: 'trivial' }).length, 1)
    assert.equal(queryEntries(repo, { effort: 'trivial,moderate' }).length, 2)
    assert.equal(queryEntries(repo, { effort: 'significant' }).length, 1)
  })

  it('excludes entries with no effort recorded rather than guessing', () => {
    const repo = makeRepo()
    recordRun(repo, { shipped: [finding()] }, { source: 's' })
    assert.equal(queryEntries(repo, { effort: 'trivial' }).length, 0)
  })

  it('combines with state and source', () => {
    const repo = makeRepo()
    recordRun(repo, { shipped: [finding({ effort: 'trivial' })] }, { source: 'maint' })
    recordRun(repo, { shipped: [finding({ code_path: 'b() -> y()', effort: 'trivial' })] }, { source: 'bughunt' })
    assert.equal(queryEntries(repo, { effort: 'trivial', source: 'maint' }).length, 1)
    assert.equal(queryEntries(repo, { effort: 'trivial', state: 'new' }).length, 2)
  })
})

describe('suppressionPrompt', () => {
  it('is empty when nothing is dismissed', () => {
    assert.equal(suppressionPrompt([]), '')
  })

  it('lists dismissed findings with their reasons', () => {
    const text = suppressionPrompt([
      { file: 'lib/a.dart', line: 10, category: 'race-condition', title: 'T', note: 'by design' },
    ])
    assert.match(text, /ALREADY TRIAGED/)
    assert.match(text, /lib\/a\.dart:10/)
    assert.match(text, /by design/)
  })

  it('caps the list but says so', () => {
    const many = Array.from({ length: 60 }, (_, i) => ({
      file: `lib/a${i}.dart`, line: i, category: 'c', title: `T${i}`, note: '',
    }))
    const text = suppressionPrompt(many)
    assert.match(text, /\+20 more previously dismissed/)
  })
})

describe('evidence-aware identity', () => {
  const q = (...quotes) => quotes.map(quote => ({ file: 'lib/a.dart', line: 1, quote }))
  const OLD = q("logger.i('Copying \u0024source to \u0024target');")
  const OTHER = q('if (items == null || items.isEmpty) return fallbackValue;')

  it('is still a regression when the quoted code is back', () => {
    const repo = makeRepo()
    const first = recordRun(repo, { shipped: [finding({ evidence: OLD })] }, { source: 's' })
    setState(repo, [first.new[0].fingerprint], 'fixed', 'x')
    const out = recordRun(repo, { shipped: [finding({ evidence: OLD })] }, { source: 's' })
    assert.equal(out.regression.length, 1)
  })

  it('ignores a path:line prefix and whitespace when comparing quotes', () => {
    const repo = makeRepo()
    const first = recordRun(repo, { shipped: [finding({ evidence: ['lib/a.dart:12: final value = compute(alpha, beta);'] })] }, { source: 's' })
    setState(repo, [first.new[0].fingerprint], 'fixed', 'x')
    const out = recordRun(repo, { shipped: [finding({ evidence: q('final value =  compute(alpha, beta);') })] }, { source: 's' })
    assert.equal(out.regression.length, 1)
  })

  it('records a different problem in a fixed symbol as new, linked to the old one', () => {
    const repo = makeRepo()
    const first = recordRun(repo, { shipped: [finding({ evidence: OLD })] }, { source: 's' })
    const fp = first.new[0].fingerprint
    setState(repo, [fp], 'fixed', 'x')
    const out = recordRun(repo, { shipped: [finding({ evidence: OTHER, title: 'Other' })] }, { source: 's' })
    assert.equal(out.regression.length, 0)
    assert.equal(out.new.length, 1)
    assert.equal(out.new[0].previouslyFixed, fp)
    assert.notEqual(out.new[0].fingerprint, fp)
    const entries = loadLedger(repo).entries
    assert.equal(entries.find(e => e.fingerprint === fp).state, 'fixed')
    // and the sibling is found again on the next run
    const again = recordRun(repo, { shipped: [finding({ evidence: OTHER })] }, { source: 's' })
    assert.equal(again.repeat.length, 1)
    assert.equal(again.repeat[0].fingerprint, out.new[0].fingerprint)
    assert.equal(loadLedger(repo).entries.length, 2)
  })

  it('keeps two problems of one symbol and category from the same run', () => {
    const repo = makeRepo()
    const out = recordRun(repo, { shipped: [finding({ evidence: OLD }), finding({ evidence: OTHER })] }, { source: 's' })
    assert.equal(out.new.length, 2)
    assert.equal(new Set(out.new.map(f => f.fingerprint)).size, 2)
  })

  it('suppresses a dismissed finding on the same code, and leaves its entry as it was', () => {
    const repo = makeRepo()
    const first = recordRun(repo, { shipped: [finding({ evidence: OLD, title: 'Ours' })] }, { source: 's' })
    setState(repo, [first.new[0].fingerprint], 'dismissed', 'by design')
    const out = recordRun(repo, { shipped: [finding({ evidence: OLD, title: 'Reworded' })] }, { source: 's' })
    assert.equal(out.suppressed.length, 1)
    assert.equal(loadLedger(repo).entries[0].title, 'Ours')
    // no quote to compare: the dismissal still holds
    assert.equal(recordRun(repo, { shipped: [finding()] }, { source: 's' }).suppressed.length, 1)
  })

  it('does not hide another problem behind a dismissal, and stays quiet once that is dismissed too', () => {
    const repo = makeRepo()
    const first = recordRun(repo, { shipped: [finding({ evidence: OLD })] }, { source: 's' })
    const fp = first.new[0].fingerprint
    setState(repo, [fp], 'dismissed', 'by design')
    const out = recordRun(repo, { shipped: [finding({ evidence: OTHER })] }, { source: 's' })
    assert.equal(out.suppressed.length, 0)
    assert.deepEqual(out.new[0].previouslyDismissed, { fingerprint: fp, note: 'by design' })
    setState(repo, [out.new[0].fingerprint], 'dismissed', 'also fine')
    const again = recordRun(repo, { shipped: [finding({ evidence: OTHER }), finding({ evidence: OLD })] }, { source: 's' })
    assert.equal(again.suppressed.length, 2)
    assert.equal(again.new.length, 0)
  })
})

describe('backfill', () => {
  it('fills what is missing and never overwrites', () => {
    const repo = makeRepo()
    const fp = recordRun(repo, { shipped: [finding({ title: 'Ours', effort: 'trivial' })] }, { source: 's', now: '2026-01-01T00:00:00.000Z' }).new[0].fingerprint
    recordRun(repo, { shipped: [finding({ title: 'Newer', effort: 'moderate' })] }, { source: 's', now: '2026-01-02T00:00:00.000Z' })
    const data = loadLedger(repo)
    data.entries[0].title = 'Ours'
    delete data.entries[0].effort
    saveLedger(repo, data)
    backfillFromRuns(repo)
    const entry = loadLedger(repo).entries.find(e => e.fingerprint === fp)
    assert.equal(entry.title, 'Ours')
    assert.equal(entry.effort, 'trivial')
  })
})

describe('partial fixes', () => {
  it('reports a re-sighted partial fix apart, with what was left', () => {
    const repo = makeRepo()
    const first = recordRun(repo, { shipped: [finding()] }, { source: 's' })
    const fp = first.new[0].fingerprint
    setState(repo, [fp], 'fixed', 'x', { partial: 'one caller keeps its own dispose: it logs' })
    const out = recordRun(repo, { shipped: [finding()] }, { source: 's' })
    assert.equal(out.regression.length, 0)
    assert.equal(out.partial.length, 1)
    assert.match(out.partial[0].remaining, /keeps its own dispose/)
    assert.equal(loadLedger(repo).entries[0].state, 'fixed')
  })
})

describe('fixed-pending and landing', () => {
  const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  function gitRepo() {
    const dir = mkdtempSync(join(tmpdir(), 'ledger-git-'))
    temps.push(dir)
    git(dir, 'init', '-q', '-b', 'main')
    git(dir, 'config', 'user.email', 't@t'); git(dir, 'config', 'user.name', 't')
    git(dir, 'config', 'commit.gpgsign', 'false'); git(dir, 'config', 'core.hooksPath', '/dev/null')
    mkdirSync(join(dir, 'lib')); writeFileSync(join(dir, 'lib/a.dart'), 'one\n')
    git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'base')
    return dir
  }
  const record = repo => recordRun(repo, { shipped: [finding({ file: 'lib/a.dart' })] }, { source: 's' }).new[0].fingerprint
  const stateOf = repo => loadLedger(repo).entries[0].state

  it('does not call a pending fix a regression', () => {
    const repo = makeRepo()
    const first = recordRun(repo, { shipped: [finding()] }, { source: 's' })
    setState(repo, [first.new[0].fingerprint], 'fixed-pending', 'x', { branch: 'b' })
    const out = recordRun(repo, { shipped: [finding()] }, { source: 's' })
    assert.equal(out.regression.length, 0)
    assert.equal(out.pending.length, 1)
    assert.equal(out.pending[0].branch, 'b')
  })

  it('refuses `fixed` with a commit that is not on main', () => {
    const repo = gitRepo(); const fp = record(repo)
    git(repo, 'checkout', '-qb', 'fix'); writeFileSync(join(repo, 'lib/a.dart'), 'two\n')
    git(repo, 'commit', '-qam', 'fix')
    const sha = git(repo, 'rev-parse', 'HEAD')
    assert.throws(() => setState(repo, [fp], 'fixed', 'x', { commit: sha }), /not on main/)
    assert.equal(stateOf(repo), 'new')
  })

  it('promotes once the commit is on main, also after a rebase', () => {
    const repo = gitRepo(); const fp = record(repo)
    git(repo, 'checkout', '-qb', 'fix'); writeFileSync(join(repo, 'lib/a.dart'), 'two\n')
    git(repo, 'commit', '-qam', 'fix')
    const sha = git(repo, 'rev-parse', 'HEAD')
    setState(repo, [fp], 'fixed-pending', 'x', { commit: sha, branch: 'fix' })
    assert.equal(landPending(repo).landed.length, 0)
    assert.equal(stateOf(repo), 'fixed-pending')
    git(repo, 'checkout', '-q', 'main'); writeFileSync(join(repo, 'b.txt'), 'x\n')
    git(repo, 'add', 'b.txt'); git(repo, 'commit', '-qm', 'other'); git(repo, 'cherry-pick', 'fix')
    assert.equal(landPending(repo).landed.length, 1)
    assert.equal(stateOf(repo), 'fixed')
  })

  it('promotes an uncommitted fix on main when its file is committed, and flags a lost one', () => {
    const repo = gitRepo(); const fp = record(repo)
    writeFileSync(join(repo, 'lib/a.dart'), 'two\n')
    setState(repo, [fp], 'fixed-pending', 'x')
    assert.equal(landPending(repo).waiting.length, 1)
    git(repo, 'checkout', '-q', '--', 'lib/a.dart')
    assert.equal(landPending(repo).lost.length, 1)
    assert.equal(stateOf(repo), 'fixed-pending')
    writeFileSync(join(repo, 'lib/a.dart'), 'two\n')
    git(repo, 'commit', '-qam', 'fix')
    assert.equal(landPending(repo).landed.length, 1)
    assert.equal(stateOf(repo), 'fixed')
  })
})

describe('verdicts that must survive a second write', () => {
  it('keeps what a partial fix left alone when the commit is added later', () => {
    const repo = makeRepo()
    const fp = recordRun(repo, { shipped: [finding()] }, { source: 's' }).new[0].fingerprint
    setState(repo, [fp], 'fixed-pending', 'x', { branch: 'fix', worktree: '/tmp/some-worktree', partial: 'site b logs' })
    setState(repo, [fp], 'fixed-pending', 'y')
    const entry = loadLedger(repo).entries[0]
    assert.equal(entry.remaining, 'site b logs')
    assert.equal(entry.branch, 'fix')
    assert.equal(entry.worktree, '/tmp/some-worktree')
    setState(repo, [fp], 'new'); setState(repo, [fp], 'fixed', 'z')
    assert.equal(loadLedger(repo).entries[0].remaining, undefined)
  })

  it('does not announce an unsettled finding as a regression', () => {
    const repo = makeRepo()
    const fp = recordRun(repo, { shipped: [finding()] }, { source: 's' }).new[0].fingerprint
    setState(repo, [fp], 'fixed', 'x')
    const out = recordRun(repo, { alsoNoted: [finding({ _verdict: 'uncertain' })] }, { source: 's' })
    assert.equal(out.regression.length, 0)
    assert.equal(out.unsettled.length, 1)
    assert.equal(loadLedger(repo).entries[0].state, 'fixed')
    const again = recordRun(repo, { shipped: [finding({ _verdict: 'confirmed' })] }, { source: 's' })
    assert.equal(again.regression.length, 1)
  })
})

describe('paths cut by versions before 2.1.0', () => {
  const setup = (...files) => {
    const repo = makeRepo()
    rmSync(join(repo, '.git'), { recursive: true }); execFileSync('git', ['init', '-q'], { cwd: repo })
    for (const f of files) { mkdirSync(join(repo, f, '..'), { recursive: true }); writeFileSync(join(repo, f), 'x\n') }
    execFileSync('git', ['add', '-A'], { cwd: repo })
    return repo
  }
  const old = (over = {}) => ({ fingerprint: 'aaaaaaaaaaaa', file: 'src/lib.rs', line: 1, symbol: 'run', category: 'race-condition', title: 'T', severity: 'HIGH', state: 'dismissed', note: 'n', source: 's', runs: [], ...over })

  it('restores the one file it can be, keeps the ID, and still suppresses', () => {
    const repo = setup('core/src/lib.rs', 'ai/src/main.rs')
    saveLedger(repo, { entries: [old()] })
    const out = recordRun(repo, { shipped: [finding({ file: 'core/src/lib.rs', symbol: 'run' })] }, { source: 's' })
    assert.equal(out.repairedPaths, 1)
    assert.equal(out.suppressed.length, 1)
    assert.equal(loadLedger(repo).entries[0].file, 'core/src/lib.rs')
    assert.equal(loadLedger(repo).entries[0].fingerprint, 'aaaaaaaaaaaa')
  })

  it('does not guess between two files, so neither inherits the dismissal', () => {
    const repo = setup('core/src/lib.rs', 'ai/src/lib.rs')
    saveLedger(repo, { entries: [old()] })
    const out = recordRun(repo, { shipped: [finding({ file: 'ai/src/lib.rs', symbol: 'run' })] }, { source: 's' })
    assert.equal(out.new.length, 1)
    assert.equal(out.ambiguousPaths[0].candidates.length, 2)
  })

  it('asks the archived runs when several files fit', () => {
    const repo = setup('core/src/lib.rs', 'ai/src/lib.rs')
    const f = finding({ file: 'ai/src/lib.rs', symbol: 'run' })
    recordRun(repo, { shipped: [f] }, { source: 's' })
    const data = { entries: [old({ fingerprint: fingerprint({ ...f, file: 'src/lib.rs' }, repo) })] }
    assert.equal(repairPaths(repo, data).repaired[0].to, 'ai/src/lib.rs')
  })

  it('does not move the entry of a deleted file onto another file', () => {
    const repo = setup('lib/main.dart', 'example/lib/main.dart')
    const git = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...a], { cwd: repo })
    git('commit', '-qm', 'base'); git('rm', '-q', 'lib/main.dart'); git('commit', '-qm', 'gone')
    saveLedger(repo, { entries: [old({ file: 'lib/main.dart' })] })
    const out = recordRun(repo, { shipped: [finding({ file: 'example/lib/main.dart', symbol: 'run', severity: 'CRITICAL' })] }, { source: 's' })
    assert.equal(out.repairedPaths, undefined)
    assert.equal(out.new.length, 1)
  })

  it('leaves a file no tracked file ends with alone', () => {
    const repo = setup('core/src/other.rs')
    const data = { entries: [old()] }
    assert.deepEqual(repairPaths(repo, data), { repaired: [], ambiguous: [] })
  })
})
