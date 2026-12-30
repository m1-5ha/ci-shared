#!/usr/bin/env node
/**
 * Audit findings ledger — cross-run memory for the audit commands.
 *
 * WHY THIS EXISTS
 * The audit commands are stateless: every run re-derives every finding from
 * scratch, so a finding a human already dismissed comes back on the next run,
 * and is re-reviewed at full cost. Unattended (nightly) runs make that worse,
 * not better: the false-positive review cost is constant while the rate of
 * genuinely new findings drops. This ledger is the memory that fixes it.
 *
 * WHAT IT GUARANTEES
 * - A finding dismissed once is never re-surfaced (suppressed at record time,
 *   and hinted into scanner prompts so the tokens are not spent re-finding it).
 * - A finding marked `fixed` that reappears is flagged as a REGRESSION rather
 *   than suppressed — a fix that came undone is the most valuable signal here.
 * - Nothing is dropped silently: every suppression is reported with the reason
 *   and the match strength that caused it.
 *
 * FINGERPRINTS
 * Deliberately computed HERE and nowhere else. Workflow scripts stay pure
 * finders; if the hash lived in two places it would drift and suppression
 * would silently stop matching. Line numbers are NOT part of the hash (code
 * moves); path + category + symbol are. The symbol comes from whichever shape
 * the producing command emits: an explicit `symbol` (the enclosing
 * declaration, which the maintenance/quality audits know) or a traced
 * `code_path` (which the bug hunt produces). See `symbolOf`.
 *
 * Zero dependencies, Node >= 18. Run
 * `node "${CLAUDE_PLUGIN_ROOT}/scripts/ledger.mjs" help`.
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const LEDGER_VERSION = 1

/**
 * States a finding can hold. `dismissed`/`wontfix` suppress future reports.
 *
 * `fixed` means the fix is on the main branch. A fix that exists only in a
 * worktree, on a branch or uncommitted is `fixed-pending`: marked
 * `fixed`, it would make the next audit trust the ledger while the old code is
 * still there. `land` promotes them.
 */
export const STATES = ['new', 'confirmed', 'fixed-pending', 'fixed', 'dismissed', 'wontfix']
const SUPPRESSING_STATES = new Set(['dismissed', 'wontfix'])

/** How far a finding may drift (in lines) and still count as the same one. */
const DEFAULT_LINE_WINDOW = 25

/** Max suppressions inlined into scanner prompts. The record-time filter is
 *  authoritative, so truncating here only costs tokens, never correctness. */
const PROMPT_SUPPRESSION_CAP = 40

const SEVERITY_RANK = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 }

/**
 * Descriptive metadata carried on an entry but NOT part of its identity.
 * These are refreshed every time a finding is re-sighted, so an entry recorded
 * before a producing command learned to emit a field gets it filled in on the
 * next run rather than staying permanently blank.
 *
 * Identity inputs (file, category, symbol) are deliberately absent: refreshing
 * one would desync the entry from the fingerprint that was derived from it, and
 * fingerprints must never change — they are what the user's notes, dismissals
 * and report IDs refer to.
 *
 * Human verdicts (state, note) are absent for the obvious reason.
 */
const ENRICHABLE_FIELDS = ['title', 'severity', 'effort', 'lines_saved', 'related_files']

/** Copy enrichable metadata from a finding onto an entry. Returns the changed keys. */
function enrich(entry, finding, { onlyMissing = false } = {}) {
  const changed = []
  for (const key of ENRICHABLE_FIELDS) {
    const value = finding[key]
    if (value === undefined || value === null || value === '') continue
    if (onlyMissing && entry[key] !== undefined && entry[key] !== '') continue
    const next = key === 'severity' ? String(value).toUpperCase() : value
    if (JSON.stringify(entry[key]) === JSON.stringify(next)) continue
    entry[key] = next
    changed.push(key)
  }
  // One string: a list would put each hash on its own line of a tracked file.
  const keys = evidenceKeys(finding).join(' ')
  if (onlyMissing && entry.evidenceKeys) return changed
  if (keys && entry.evidenceKeys !== keys) {
    entry.evidenceKeys = keys
    changed.push('evidenceKeys')
  }
  return changed
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/** Walk up from `start` until a directory containing `.git` is found. */
export function findRepoRoot(start) {
  let dir = resolve(start)
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir
    const parent = dirname(dir)
    if (parent === dir) return resolve(start)
    dir = parent
  }
}

function paths(repoRoot) {
  const auditDir = join(repoRoot, '.claude', 'audit')
  return {
    auditDir,
    ledger: join(auditDir, 'ledger.json'),
    runsDir: join(auditDir, 'runs'),
  }
}

// ---------------------------------------------------------------------------
// Normalisation + fingerprinting
// ---------------------------------------------------------------------------

/**
 * Repo-relative, forward-slashed, no leading `./`. A relative path is kept
 * whole: `core/src/lib.rs` and `ai/src/lib.rs` are two files. An absolute path
 * from another checkout (a worktree, a CI runner) is reduced to its longest
 * ending that exists here, or failing that to its first source root.
 */
export function normalisePath(file, repoRoot) {
  const p = String(file || '').trim().replace(/\\/g, '/')
  if (!p) return ''
  if (!/^(\/|[A-Za-z]:\/)/.test(p)) return p.replace(/^(\.\/)+/, '')
  if (repoRoot) {
    const root = repoRoot.replace(/\\/g, '/').replace(/\/$/, '')
    if (p.startsWith(root + '/')) return p.slice(root.length + 1)
    const parts = p.split('/').filter(Boolean)
    for (let i = 1; i < parts.length; i++) {
      const tail = parts.slice(i).join('/')
      if (existsSync(join(repoRoot, tail))) return tail
    }
  }
  return cutToSourceRoot(p)
}

/** From the first conventional source root on. All paths were cut this way before 2.1.0. */
function cutToSourceRoot(p) {
  const extraRoots = (process.env.DEBUG_AUDIT_SOURCE_ROOTS || '')
    .split(',').map(s => s.trim()).filter(Boolean)
  const roots = [...new Set([
    'lib', 'src', 'app', 'test', 'tests', 'spec', 'tool', 'tools', 'bin', 'web',
    'ios', 'android', 'pkg', 'cmd', 'internal', 'packages', 'apps', 'services',
    ...extraRoots,
  ])].map(r => r.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const anchor = p.match(new RegExp(`(?:^|/)((?:${roots.join('|')})/.*)$`))
  return (anchor ? anchor[1] : p).replace(/^\.\//, '')
}

/**
 * Give entries recorded before 2.1.0 their full path back. Only when it is
 * certain: the stored path does not exist and never did (a deleted file is not
 * a cut path), and one tracked file ends with it, or an archived run names
 * which of several it was. A shallow clone cannot tell, so nothing is touched. The fingerprint, which is
 * the ID in reports and notes, stays. Returns what changed and what is unclear.
 */
export function repairPaths(repoRoot, data) {
  const out = { repaired: [], ambiguous: [] }
  const broken = data.entries.filter(e => e.file && !existsSync(join(repoRoot, e.file)))
  if (!broken.length) return out
  if (git(repoRoot, 'rev-parse', '--is-shallow-repository') !== 'false') return out
  const deleted = new Set((git(repoRoot, '-c', 'core.quotePath=false', 'log', '--format=', '--name-only', '--diff-filter=D', '--no-renames') || '').split('\n'))
  const names = (git(repoRoot, '-c', 'core.quotePath=false', 'ls-files') || '').split('\n').filter(Boolean)
  let archived = null
  for (const entry of broken) {
    if (deleted.has(entry.file)) continue
    let candidates = names.filter(n => n.endsWith('/' + entry.file) && cutToSourceRoot(n) === entry.file)
    if (candidates.length > 1) {
      archived = archived || archivedPaths(repoRoot)
      const seen = archived.get(entry.fingerprint)
      if (seen) candidates = candidates.filter(n => seen.has(n))
    }
    if (candidates.length === 1) {
      out.repaired.push({ fingerprint: entry.fingerprint, from: entry.file, to: candidates[0] })
      entry.file = candidates[0]
    } else if (candidates.length) out.ambiguous.push({ fingerprint: entry.fingerprint, file: entry.file, candidates })
  }
  return out
}

/** Old fingerprint -> the full paths archived runs gave for it. */
function archivedPaths(repoRoot) {
  const { runsDir } = paths(repoRoot)
  const map = new Map()
  if (!existsSync(runsDir)) return map
  for (const file of readdirSync(runsDir).filter(f => f.endsWith('.json'))) {
    let payload
    try { payload = JSON.parse(readFileSync(join(runsDir, file), 'utf8')).payload } catch { continue }
    for (const f of extractFindings(payload)) {
      const full = normalisePath(f.file, repoRoot)
      const old = createHash('sha1').update(`${cutToSourceRoot(full)}|${normaliseCategory(f.category)}|${symbolOf(f)}`).digest('hex').slice(0, 12)
      if (!map.has(old)) map.set(old, new Set())
      map.get(old).add(full)
    }
  }
  return map
}

/** lowercase, non-alphanumerics collapsed to single dashes. */
export function normaliseCategory(category) {
  return String(category || 'unspecified')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'unspecified'
}

/**
 * Innermost symbol of a traced call path: the last `identifier(` in the
 * string. `A.load() -> B.decode() -> _writeSlot()` yields `_writeslot`.
 * Falls back to the last dotted identifier, then to ''.
 */
export function extractSymbol(codePath) {
  const s = String(codePath || '')
  if (!s) return ''
  const calls = [...s.matchAll(/([A-Za-z_$][\w$]*)\s*\(/g)].map(m => m[1])
  if (calls.length) return calls[calls.length - 1].toLowerCase()
  const idents = [...s.matchAll(/([A-Za-z_$][\w$.]*)/g)].map(m => m[1])
  if (!idents.length) return ''
  const last = idents[idents.length - 1]
  return last.split('.').pop().toLowerCase()
}

/**
 * The symbol that identifies a finding, from either shape a command produces:
 * an explicit `symbol` (the enclosing declaration — what the maintenance and
 * quality audits know) or a traced `code_path` (what the bug hunt produces).
 *
 * Explicit wins: it is stated rather than parsed out of prose, so it is the
 * more reliable of the two whenever a command bothers to emit it.
 */
export function symbolOf(finding) {
  const explicit = String(finding?.symbol || '').trim()
  if (explicit) {
    return explicit.replace(/\(\s*\)$/, '').split('.').pop().toLowerCase()
  }
  return extractSymbol(finding?.code_path)
}

/**
 * Stable identity for a finding. Line is excluded on purpose: code moves and
 * a fingerprint that changed on every edit would suppress nothing.
 */
export function fingerprint(finding, repoRoot) {
  const path = normalisePath(finding.file, repoRoot)
  const category = normaliseCategory(finding.category)
  const symbol = symbolOf(finding)
  return createHash('sha1')
    .update(`${path}|${category}|${symbol}`)
    .digest('hex')
    .slice(0, 12)
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

/**
 * Decide whether `finding` is the same issue as ledger `entry`.
 * Returns null, or { strength: 'exact'|'symbol'|'near', reason }.
 *
 * `exact`  — identical fingerprint.
 * `symbol` — same file and same non-empty symbol; the category label drifted
 *            or the code moved. Still the same defect.
 * `near`   — same file and category within DEFAULT_LINE_WINDOW lines. Only
 *            consulted when at least one side has no traced call path, so it
 *            can never override the stronger symbol signal.
 *
 * Deliberately biased towards NOT matching. A false match makes a real bug
 * inherit an older dismissal and vanish; a missed match only costs one extra
 * dismissal. The first failure mode is much worse than the second.
 */
/**
 * Labels different runs gave the same kind of finding. Compared, never hashed:
 * a fingerprint keeps the label it was recorded with.
 */
const CATEGORY_FAMILIES = {
  'dead-code': ['dead-api', 'dead-write', 'unused-code'],
  dry: ['duplication', 'logic-dup', 'structural-dup', 'copy-paste', 'copy-paste-drift'],
  'over-engineering': ['thin-wrapper', 'pass-through', 'pass-through-getter', 'delegation', 'delegation-chain', 'over-abstraction'],
  readability: ['long-method', 'verbose-logging', 'logging', 'dead-comment', 'stale-comment'],
  'race-condition': ['race', 'concurrency'],
}
const FAMILY_OF = new Map(
  Object.entries(CATEGORY_FAMILIES).flatMap(([family, labels]) => labels.map(l => [l, family])),
)
const familyOf = category => FAMILY_OF.get(category) || category

const EVIDENCE_CAP = 16

/**
 * Hashes of the code lines a finding quotes, whitespace and any `path:line:`
 * prefix removed. This is what tells "the fix came undone" from "another
 * problem in the same method": path + category + symbol cannot.
 */
export function evidenceKeys(finding) {
  const list = Array.isArray(finding?.evidence) ? finding.evidence : finding?.evidence ? [finding.evidence] : []
  const keys = new Set()
  for (const item of list) {
    const quote = typeof item === 'string' ? item : item?.quote || item?.code || ''
    for (const raw of String(quote).split('\n')) {
      const line = raw
        .replace(/^\s*`?(?:[\w./-]+\.\w+)?:?\d+(?:-\d+)?:\s*/, '')
        .replace(/[\s`]+/g, '')
      if (line.length < 15) continue
      keys.add(createHash('sha1').update(line).digest('hex').slice(0, 10))
      if (keys.size >= EVIDENCE_CAP) return [...keys]
    }
  }
  return [...keys]
}

/** true: shares a quoted line. false: both quote code, none shared. null: unknown. */
function sameEvidence(keys, entry) {
  const known = String(entry.evidenceKeys || '').split(' ').filter(Boolean)
  if (!keys.length || !known.length) return null
  return keys.some(k => known.includes(k))
}

export function matchEntry(finding, entry, repoRoot, lineWindow = DEFAULT_LINE_WINDOW) {
  const fp = finding._fingerprint || fingerprint(finding, repoRoot)
  const path = normalisePath(finding.file, repoRoot)
  // The file first: an entry whose path was repaired keeps its old fingerprint,
  // which may be the one of another file today.
  if (path !== entry.file) return null
  if (fp === entry.fingerprint) return { strength: 'exact', reason: 'identical fingerprint' }

  const symbol = symbolOf(finding)
  if (symbol && entry.symbol) {
    // Both sides carry the strong signal, so trust it in both directions:
    // same symbol means the same defect, a different symbol means a different
    // one. Falling through to the line-window rule here would merge two
    // genuinely distinct defects that happen to sit near each other.
    if (symbol !== entry.symbol) return null

    // A symbol is not always small. A factory, a hook or a god-class holds
    // several unrelated defects, and two of them under one entry is not a
    // drifted label: it is one finding wearing another's identity, which is
    // how a dismissal, a note and a `fixed` state end up on the wrong bug.
    // Category is what separates them, and it is already the fingerprint's
    // third component, so two concrete categories under one symbol are two
    // entries by construction. Only drift TO or FROM an unlabelled finding is
    // the case this branch was written for: `unspecified` is what the bug
    // hunt stamps on an `alsoNoted` finding, whose category is trimmed rather
    // than genuinely absent. Refusing here follows the bias stated above —
    // one extra dismissal costs less than a real bug inheriting an old one.
    const category = normaliseCategory(finding.category)
    if (
      familyOf(category) !== familyOf(entry.category) &&
      category !== 'unspecified' &&
      entry.category !== 'unspecified'
    ) {
      return null
    }

    return { strength: 'symbol', reason: `same symbol \`${symbol}\` in ${path}` }
  }

  // At least one side has no traced call path (an `alsoNoted` entry, or a
  // finding from a command that does not produce one). Proximity is all we
  // have left.
  const category = normaliseCategory(finding.category)
  const line = Number(finding.line) || 0
  const entryLine = Number(entry.line) || 0
  if (category === entry.category && Math.abs(line - entryLine) <= lineWindow) {
    return {
      strength: 'near',
      reason: `same category \`${category}\` in ${path} within ${lineWindow} lines of :${entryLine}, and neither side has a traced call path`,
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Ledger I/O
// ---------------------------------------------------------------------------

export function loadLedger(repoRoot) {
  const { ledger } = paths(repoRoot)
  if (!existsSync(ledger)) return { version: LEDGER_VERSION, entries: [] }
  try {
    const parsed = JSON.parse(readFileSync(ledger, 'utf8'))
    if (!parsed || !Array.isArray(parsed.entries)) {
      throw new Error('ledger.json has no `entries` array')
    }
    return { version: parsed.version ?? LEDGER_VERSION, entries: parsed.entries }
  } catch (err) {
    throw new Error(`Could not read ${ledger}: ${err.message}`)
  }
}

export function saveLedger(repoRoot, data) {
  const { auditDir, ledger } = paths(repoRoot)
  mkdirSync(auditDir, { recursive: true })
  const sorted = [...data.entries].sort((a, b) => {
    const s = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9)
    if (s !== 0) return s
    return String(a.file).localeCompare(String(b.file))
  })
  writeFileSync(ledger, `${JSON.stringify({ version: LEDGER_VERSION, entries: sorted }, null, 2)}\n`)
}

// ---------------------------------------------------------------------------
// Finding extraction
// ---------------------------------------------------------------------------

/**
 * Accepts any of: a raw workflow result ({shipped, alsoNoted}), a generic
 * {findings: []}, or a bare array. Tags each finding with where it came from
 * so `alsoNoted` entries are not mistaken for headline results.
 */
export function extractFindings(payload) {
  if (Array.isArray(payload)) return payload.map(f => ({ ...f, _tier: f._tier || 'shipped' }))
  if (!payload || typeof payload !== 'object') return []
  const out = []
  for (const f of payload.shipped || []) out.push({ ...f, _tier: 'shipped' })
  for (const f of payload.alsoNoted || []) out.push({ ...f, _tier: 'also-noted' })
  for (const f of payload.findings || []) out.push({ ...f, _tier: f._tier || 'shipped' })
  return out
}

// ---------------------------------------------------------------------------
// Record
// ---------------------------------------------------------------------------

/**
 * Merge a run's findings into the ledger.
 *
 * Outcome per finding:
 *   suppressed — matched a dismissed/wontfix entry. Not reported to the user.
 *                Only when it quotes the same code (or a side quotes none):
 *                other code is `new` with `previouslyDismissed`.
 *   regression — matched an entry marked `fixed`. Reopened and flagged loudly.
 *                Only when it quotes the same code (or a side quotes none):
 *                other code in a fixed symbol is `new` with `previouslyFixed`.
 *   pending    — matched a fix that is not on main yet.
 *   partial    — matched a fix that deliberately left some sites alone.
 *   unsettled  — matched a `fixed` entry, but the validator could not confirm it.
 *                The entry stays `fixed`: a doubt is not a regression.
 *   repeat     — matched an open entry (new/confirmed). seenCount incremented.
 *   new        — no match. Added as `new`.
 */
export function recordRun(repoRoot, payload, { source = 'unknown', scope = '', runId, now } = {}) {
  const stamp = now || new Date().toISOString()
  const id = runId || `${stamp.replace(/[:.]/g, '-')}-${source}`
  const data = loadLedger(repoRoot)
  const repair = repairPaths(repoRoot, data)
  const findings = extractFindings(payload)

  const result = {
    runId: id, source, scope, at: stamp,
    new: [], repeat: [], regression: [], pending: [], partial: [], unsettled: [], suppressed: [], enriched: [],
    ...(repair.repaired.length ? { repairedPaths: repair.repaired.length } : {}),
    ...(repair.ambiguous.length ? { ambiguousPaths: repair.ambiguous } : {}),
  }

  // Collapse duplicates inside this run before touching the ledger. Same
  // fingerprint but no shared quoted line means two problems in one symbol:
  // both stay.
  const unique = []
  for (const f of findings) {
    const next = { ...f, _fingerprint: fingerprint(f, repoRoot), _keys: evidenceKeys(f) }
    const at = unique.findIndex(u =>
      u._fingerprint === next._fingerprint && sameEvidence(next._keys, { evidenceKeys: u._keys.join(' ') }) !== false)
    if (at < 0) unique.push(next)
    else if ((next.confidence || 0) > (unique[at].confidence || 0)) unique[at] = next
  }

  const claimed = new Set()
  for (const finding of unique) {
    const keys = finding._keys
    let fp = finding._fingerprint
    let matched = null
    let match = null
    let best = Infinity
    let previouslyFixed = null
    let previouslyDismissed = null
    for (const entry of data.entries) {
      const m = matchEntry(finding, entry, repoRoot)
      if (!m) continue
      const same = sameEvidence(keys, entry)
      // Other code than the one that was fixed, or than the entry another
      // finding of this run already took: not this entry.
      // Nor the one that was dismissed: a dismissal covers the code it was about,
      // not every later bug of the same kind in the same function.
      const settled = entry.state === 'fixed' || SUPPRESSING_STATES.has(entry.state)
      if (same === false && (settled || claimed.has(entry.fingerprint))) {
        if (entry.state === 'fixed') previouslyFixed = previouslyFixed || entry.fingerprint
        else if (settled) previouslyDismissed = previouslyDismissed || entry
        continue
      }
      // A shared quote is the strongest signal, then the match strength.
      const rank = rankStrength(m.strength) + (same ? 0 : 10)
      if (rank < best) {
        best = rank
        match = m
        matched = entry
      }
    }
    if (!matched) {
      // The plain fingerprint may belong to the sibling just ruled out.
      const taken = new Set(data.entries.map(e => e.fingerprint))
      for (let n = 2; taken.has(fp); n++) {
        fp = createHash('sha1').update(`${finding._fingerprint}#${n}`).digest('hex').slice(0, 12)
      }
    }
    claimed.add(matched ? matched.fingerprint : fp)

    const summary = {
      fingerprint: matched ? matched.fingerprint : fp,
      file: normalisePath(finding.file, repoRoot),
      line: Number(finding.line) || 0,
      severity: String(finding.severity || 'MEDIUM').toUpperCase(),
      category: normaliseCategory(finding.category),
      title: String(finding.title || '(untitled)'),
      tier: finding._tier || 'shipped',
    }
    if (finding._verdict) summary.verdict = finding._verdict
    if (!matched && previouslyFixed) summary.previouslyFixed = previouslyFixed
    if (!matched && previouslyDismissed) {
      summary.previouslyDismissed = { fingerprint: previouslyDismissed.fingerprint, note: previouslyDismissed.note || '' }
    }

    if (!matched) {
      const entry = {
        fingerprint: fp,
        file: summary.file,
        line: summary.line,
        symbol: symbolOf(finding),
        category: summary.category,
        title: summary.title,
        severity: summary.severity,
        state: 'new',
        note: '',
        source,
        firstSeen: stamp,
        lastSeen: stamp,
        seenCount: 1,
        runs: [id],
      }
      if (previouslyFixed) entry.previouslyFixed = previouslyFixed
      if (previouslyDismissed) entry.previouslyDismissed = previouslyDismissed.fingerprint
      enrich(entry, finding)
      data.entries.push(entry)
      result.new.push(summary)
      continue
    }

    matched.lastSeen = stamp
    matched.seenCount = (matched.seenCount || 0) + 1
    if (!matched.runs.includes(id)) matched.runs.push(id)
    // Keep the newest location so the entry stays navigable as code moves.
    matched.line = summary.line
    // Re-sighting is also the moment to fill in metadata the entry is missing,
    // e.g. an entry recorded before the producing command emitted `effort`.
    // A dismissed entry keeps the title and the code its note is about.
    const enriched = enrich(matched, finding, { onlyMissing: SUPPRESSING_STATES.has(matched.state) })
    if (enriched.length) {
      result.enriched.push({ fingerprint: matched.fingerprint, fields: enriched })
    }
    if (SUPPRESSING_STATES.has(matched.state)) {
      result.suppressed.push({
        ...summary,
        state: matched.state,
        matchStrength: match.strength,
        matchReason: match.reason,
        dismissalNote: matched.note || '',
      })
      continue
    }
    if (matched.state === 'fixed-pending') {
      result.pending.push({
        ...summary, branch: matched.branch || '', commit: matched.commit || '', worktree: matched.worktree || '',
        pendingSince: matched.pendingSince || '',
      })
      continue
    }
    if (matched.state === 'fixed' && matched.remaining) {
      result.partial.push({ ...summary, remaining: matched.remaining })
      continue
    }
    if (matched.state === 'fixed' && finding._verdict === 'uncertain') {
      result.unsettled.push({ ...summary, state: 'fixed' })
      continue
    }
    if (matched.state === 'fixed') {
      matched.state = 'new'
      matched.regressionOf = matched.regressionOf || []
      matched.regressionOf.push(id)
      result.regression.push({ ...summary, matchStrength: match.strength, matchReason: match.reason })
      continue
    }
    result.repeat.push({ ...summary, state: matched.state, matchStrength: match.strength })
  }

  saveLedger(repoRoot, data)
  archiveRun(repoRoot, id, { meta: { runId: id, source, scope, at: stamp }, outcome: result, payload })
  return result
}

function rankStrength(strength) {
  return { exact: 0, symbol: 1, near: 2 }[strength] ?? 9
}

function archiveRun(repoRoot, id, body) {
  const { runsDir } = paths(repoRoot)
  mkdirSync(runsDir, { recursive: true })
  writeFileSync(join(runsDir, `${id}.json`), `${JSON.stringify(body, null, 2)}\n`)
}

/**
 * Replay every archived run to fill in metadata that entries are missing.
 *
 * Run archives store the producing command's payload verbatim, so fields a
 * command always emitted but the ledger did not yet persist (e.g. `effort`)
 * can be recovered without re-running the audit — which for a full maintenance
 * sweep means not spending a dozen agents to re-derive what is already on disk.
 *
 * Enrichment only. Never adds an entry, never changes a state or a note: an
 * archive is a record of what a scan said, not a verdict on it.
 *
 * Archives are gitignored, so this is a local-machine operation. On a fresh
 * clone there is nothing to replay and the next run enriches naturally instead.
 */
export function backfillFromRuns(repoRoot, { dryRun = false } = {}) {
  const { runsDir } = paths(repoRoot)
  const result = { runsReplayed: 0, entriesEnriched: 0, unmatched: 0, changes: [] }
  if (!existsSync(runsDir)) return result

  const data = loadLedger(repoRoot)
  // Oldest first: the run that created an entry fills it. Only missing fields:
  // a match on symbol alone can be a sibling, whose title must not replace ours.
  const files = readdirSync(runsDir).filter(f => f.endsWith('.json')).sort()

  for (const file of files) {
    let archive
    try {
      archive = JSON.parse(readFileSync(join(runsDir, file), 'utf8'))
    } catch {
      continue
    }
    result.runsReplayed++
    for (const finding of extractFindings(archive.payload)) {
      const fp = fingerprint(finding, repoRoot)
      const entry = data.entries.find(e => e.fingerprint === fp) || data.entries.find(e => matchEntry(finding, e, repoRoot))
      if (!entry) {
        result.unmatched++
        continue
      }
      // Compute against a copy when dry-running so nothing is written.
      const target = dryRun ? { ...entry } : entry
      const changed = enrich(target, finding, { onlyMissing: true })
      if (!changed.length) continue
      result.entriesEnriched++
      result.changes.push({
        fingerprint: entry.fingerprint,
        file: entry.file,
        title: entry.title,
        fields: changed,
      })
    }
  }

  if (!dryRun) saveLedger(repoRoot, data)
  return result
}

/** Most recently archived run, or null. */
export function latestRun(repoRoot, source) {
  const { runsDir } = paths(repoRoot)
  if (!existsSync(runsDir)) return null
  const files = readdirSync(runsDir)
    .filter(f => f.endsWith('.json') && (!source || f.endsWith(`-${source}.json`))).sort()
  if (!files.length) return null
  return JSON.parse(readFileSync(join(runsDir, files[files.length - 1]), 'utf8'))
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export function suppressions(repoRoot) {
  return loadLedger(repoRoot).entries.filter(e => SUPPRESSING_STATES.has(e.state))
}

export function queryEntries(repoRoot, { state, severity, source, effort, minSeen } = {}) {
  let entries = loadLedger(repoRoot).entries
  if (state) {
    const wanted = new Set(String(state).split(',').map(s => s.trim()))
    entries = entries.filter(e => wanted.has(e.state))
  }
  if (severity) {
    const wanted = new Set(String(severity).split(',').map(s => s.trim().toUpperCase()))
    entries = entries.filter(e => wanted.has(String(e.severity).toUpperCase()))
  }
  if (effort) {
    const wanted = new Set(String(effort).split(',').map(s => s.trim().toLowerCase()))
    entries = entries.filter(e => wanted.has(String(e.effort || '').toLowerCase()))
  }
  if (source) entries = entries.filter(e => e.source === source)
  if (minSeen) entries = entries.filter(e => (e.seenCount || 0) >= Number(minSeen))
  return entries
}

/**
 * Rewrite the `source` on existing entries, for when a command is renamed.
 *
 * `source` is descriptive, not part of a fingerprint, so this cannot change any
 * finding's identity — it only keeps `--source=` filters working against
 * entries recorded under the old command name.
 */
export function renameSource(repoRoot, from, to) {
  const data = loadLedger(repoRoot)
  const changed = []
  for (const entry of data.entries) {
    if (entry.source !== from) continue
    entry.source = to
    changed.push(entry.fingerprint)
  }
  if (changed.length) saveLedger(repoRoot, data)
  return { from, to, changed }
}

function git(cwd, ...args) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20 }).trim()
  } catch {
    return null
  }
}

/** Main refs that exist: the local branch and its remote. */
export function mainRefs(repoRoot) {
  const remote = git(repoRoot, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD')
  const names = [remote, remote?.replace(/^origin\//, ''), 'main', 'master', 'origin/main', 'origin/master']
  return [...new Set(names.filter(Boolean))].filter(r => git(repoRoot, 'rev-parse', '--verify', '-q', `${r}^{commit}`))
}

/** On main as is, or as an equivalent patch (rebased, cherry-picked). */
export function isOnMain(repoRoot, commit) {
  return mainRefs(repoRoot).some(ref =>
    git(repoRoot, 'merge-base', '--is-ancestor', commit, ref) !== null ||
    (git(repoRoot, 'cherry', ref, commit, `${commit}^`) || '').startsWith('- '))
}

/**
 * Promote every `fixed-pending` entry whose change reached main.
 *
 * With a commit: it (or an equivalent patch) is on main. Without one, only a
 * fix made in a checkout of main can be judged: its files are clean again and
 * main has a commit on one of them since. Clean with no such commit means the
 * edit was reverted or never saved: `lost`, reported and left for a human.
 */
export function landPending(repoRoot, { dryRun = false } = {}) {
  const data = loadLedger(repoRoot)
  const repair = repairPaths(repoRoot, data)
  const out = {
    landed: [], waiting: [], lost: [],
    ...(repair.repaired.length ? { repairedPaths: repair.repaired.length } : {}),
    ...(repair.ambiguous.length ? { ambiguousPaths: repair.ambiguous } : {}),
  }
  const refs = mainRefs(repoRoot)
  for (const entry of data.entries) {
    if (entry.state !== 'fixed-pending') continue
    const row = {
      fingerprint: entry.fingerprint, file: entry.file, title: entry.title,
      branch: entry.branch || '', commit: entry.commit || '', worktree: entry.worktree || '', pendingSince: entry.pendingSince || '',
    }
    let verdict = 'waiting'
    if (entry.commit) {
      if (isOnMain(repoRoot, entry.commit)) verdict = 'landed'
    } else if (refs.includes(entry.branch) && entry.worktree && existsSync(entry.worktree)) {
      const files = [...new Set([entry.file, ...(entry.related_files || [])])]
      const dirty = git(entry.worktree, 'status', '--porcelain', '--', ...files)
      if (dirty === '') {
        const commits = git(entry.worktree, 'rev-list', `${entry.baseCommit}..${entry.branch}`, '--', ...files)
        verdict = commits ? 'landed' : 'lost'
      }
    }
    out[verdict].push(row)
    if (verdict === 'landed' && !dryRun) {
      entry.state = 'fixed'
      entry.landedAt = new Date().toISOString()
    }
  }
  if ((out.landed.length || repair.repaired.length) && !dryRun) saveLedger(repoRoot, data)
  return out
}

/**
 * Write a verdict. `extra` carries what a fix needs to be trusted later:
 * `commit` and `branch` (where the change lives), `worktree` (the checkout it
 * was made in), `partial` (which sites were left alone and why).
 */
export function setState(repoRoot, fingerprints, state, note, extra = {}) {
  if (!STATES.includes(state)) {
    throw new Error(`Unknown state \`${state}\`. Valid: ${STATES.join(', ')}`)
  }
  let commit = extra.commit
  if (commit) {
    commit = git(repoRoot, 'rev-parse', '--verify', '-q', `${extra.commit}^{commit}`)
    if (!commit) throw new Error(`Unknown commit \`${extra.commit}\``)
    if (state === 'fixed' && !isOnMain(repoRoot, commit)) {
      throw new Error(`Commit ${extra.commit} is not on main: use --state=fixed-pending, then \`land\` once it is merged`)
    }
  }
  const data = loadLedger(repoRoot)
  const wanted = new Set(fingerprints)
  const changed = []
  const missing = []
  for (const fp of wanted) {
    const entry = data.entries.find(e => e.fingerprint === fp || e.fingerprint.startsWith(fp))
    if (!entry) {
      missing.push(fp)
      continue
    }
    // A second `set` on a fix, to add its commit, keeps what the first recorded.
    const wasFix = entry.state === 'fixed' || entry.state === 'fixed-pending'
    const wasPending = entry.state === 'fixed-pending'
    const worktree = extra.worktree ? resolve(extra.worktree) : (wasPending && entry.worktree) || repoRoot
    entry.state = state
    if (note !== undefined && note !== null && note !== '') entry.note = note
    if (state === 'fixed-pending') {
      if (!wasPending || !entry.pendingSince) entry.pendingSince = new Date().toISOString()
      entry.branch = extra.branch || (wasPending && !extra.worktree && entry.branch) || git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD') || ''
      entry.worktree = worktree
      if (!wasPending || extra.worktree || !entry.baseCommit) entry.baseCommit = git(worktree, 'rev-parse', 'HEAD') || ''
      if (commit) entry.commit = commit
      else delete entry.commit
    } else if (commit) {
      entry.commit = commit
    }
    if (state === 'fixed' || state === 'fixed-pending') {
      if (extra.partial) entry.remaining = extra.partial
      else if (!wasFix || extra.partial === '') delete entry.remaining
    }
    changed.push({ fingerprint: entry.fingerprint, file: entry.file, line: entry.line, title: entry.title, state })
  }
  saveLedger(repoRoot, data)
  return { changed, missing }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** Suppression block injected into scanner prompts. */
export function suppressionPrompt(entries) {
  if (!entries.length) return ''
  const shown = entries.slice(0, PROMPT_SUPPRESSION_CAP)
  const lines = shown.map(e => {
    const why = e.note ? ` — dismissed: ${e.note}` : ' — dismissed by a reviewer'
    return `- ${e.file}:${e.line} [${e.category}] ${e.title}${why}`
  })
  const truncated = entries.length > shown.length
    ? `\n(+${entries.length - shown.length} more previously dismissed; the full list is enforced after the run regardless.)`
    : ''
  return [
    '',
    '## ALREADY TRIAGED — do not report these again',
    'A human reviewer has already examined and dismissed the findings below. Do NOT report them, or minor re-wordings of them. Spend your effort elsewhere.',
    'A DIFFERENT defect in the same function or file is a new finding: report it, and quote its code.',
    'If you believe one of them is genuinely a real bug after all, do NOT file it as a finding — note it in `coverage.not_reached` with your reasoning so a human can reopen it deliberately.',
    ...lines,
    truncated,
  ].filter(Boolean).join('\n')
}

function table(rows, headers) {
  if (!rows.length) return '(none)'
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map(r => String(r[i] ?? '').length)))
  const line = cells => cells.map((c, i) => String(c ?? '').padEnd(widths[i])).join('  ')
  return [line(headers), line(widths.map(w => '-'.repeat(w))), ...rows.map(line)].join('\n')
}

function entriesTable(entries) {
  return table(
    entries.map(e => [
      e.fingerprint.slice(0, 8),
      e.state,
      e.severity,
      e.effort || '-',
      `${e.file}:${e.line}`,
      e.seenCount ?? 1,
      e.title,
    ]),
    ['ID', 'STATE', 'SEV', 'EFFORT', 'LOCATION', 'SEEN', 'TITLE'],
  )
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const HELP = `Audit findings ledger — cross-run memory for the audit commands.

USAGE
  node ledger.mjs <command> [options]

COMMANDS
  suppressions            Dismissed findings, to feed into a scan.
                          --format=json|prompt|count   (default json)

  record <run.json>       Merge a run's findings into the ledger and archive it.
                          --source=NAME   which command produced it
                          --scope=LABEL   scope the run covered
                          Prints a JSON outcome: new / repeat / regression /
                          pending / partial / unsettled / suppressed.

  list                    Query ledger entries.
                          --state=new,confirmed   --severity=CRITICAL,HIGH
                          --effort=trivial,moderate,significant
                          --source=NAME  --min-seen=N
                          --format=json|table|ids
                          "ids" prints a comma-separated list ready to paste
                          into "set".

  backfill                Replay archived runs to fill in metadata that entries
                          are missing (e.g. "effort" on entries recorded before
                          the ledger persisted it). Enrichment only: never adds
                          an entry, never changes a state or note.
                          --dry-run   report what would change, write nothing

  rename-source <old> <new>
                          Rewrite the source on existing entries after a command
                          is renamed, so --source= filters keep working. Cannot
                          change any finding's identity.

  show <fingerprint>      One entry in full (prefix match allowed).

  set <fp>[,<fp>…]        Change state.
                          --state=new|confirmed|fixed-pending|fixed|dismissed|wontfix
                          --note="why"
                          --commit=SHA      the fix; with "fixed" it must be on main
                          --branch=NAME --worktree=PATH   where a pending fix lives
                          --partial="sites left alone, and why"

  land                    Promote fixed-pending entries whose change is on main.
                          Prints landed / waiting / lost. --dry-run writes nothing.

  latest                  The most recent archived run. --format=json|table
                          --source=NAME   the latest run of that command

  stats                   Counts by state and severity.

NOTES
  dismissed / wontfix suppress a finding on all future runs.
  fixed means "on main". It does NOT suppress: the same code quoted again is a
  REGRESSION; other code in the same symbol is new, with "previouslyFixed".
  fixed-pending is a fix not on main yet; seen again it lands in "pending".
`

function parseArgs(argv) {
  const positional = []
  const flags = {}
  for (const arg of argv) {
    if (arg.startsWith('--')) {
      const [k, ...rest] = arg.slice(2).split('=')
      flags[k] = rest.length ? rest.join('=') : true
    } else {
      positional.push(arg)
    }
  }
  return { positional, flags }
}

function main(argv) {
  const { positional, flags } = parseArgs(argv)
  const command = positional[0]
  // Resolve the AUDITED repo, never this script's own location. When the
  // toolkit is installed as a plugin it lives outside the repo it audits, so
  // walking up from `import.meta.url` would find the PLUGIN's checkout and
  // silently write the ledger into the wrong project.
  const repoRoot = flags['repo-root']
    ? resolve(flags['repo-root'])
    : findRepoRoot(process.env.CLAUDE_PROJECT_DIR || process.cwd())

  if (!command || command === 'help' || flags.help) {
    process.stdout.write(HELP)
    return 0
  }

  switch (command) {
    case 'suppressions': {
      const entries = suppressions(repoRoot)
      const format = flags.format || 'json'
      if (format === 'count') process.stdout.write(`${entries.length}\n`)
      else if (format === 'prompt') process.stdout.write(`${suppressionPrompt(entries)}\n`)
      else process.stdout.write(`${JSON.stringify(entries, null, 2)}\n`)
      return 0
    }

    case 'record': {
      const runFile = positional[1]
      if (!runFile) {
        process.stderr.write('record: needs a path to the run JSON\n')
        return 2
      }
      const payload = JSON.parse(readFileSync(resolve(runFile), 'utf8'))
      const outcome = recordRun(repoRoot, payload, {
        source: flags.source || 'unknown',
        scope: flags.scope || '',
      })
      process.stdout.write(`${JSON.stringify(outcome, null, 2)}\n`)
      return 0
    }

    case 'list': {
      const entries = queryEntries(repoRoot, {
        state: flags.state,
        severity: flags.severity,
        source: flags.source,
        effort: flags.effort,
        minSeen: flags['min-seen'],
      })
      const limited = flags.limit ? entries.slice(0, Number(flags.limit)) : entries
      if (flags.format === 'table') process.stdout.write(`${entriesTable(limited)}\n`)
      else if (flags.format === 'ids') process.stdout.write(`${limited.map(e => e.fingerprint.slice(0, 8)).join(',')}\n`)
      else process.stdout.write(`${JSON.stringify(limited, null, 2)}\n`)
      return 0
    }

    case 'backfill': {
      const out = backfillFromRuns(repoRoot, { dryRun: Boolean(flags['dry-run']) })
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`)
      return 0
    }

    case 'rename-source': {
      const [, from, to] = positional
      if (!from || !to) {
        process.stderr.write('rename-source: needs <old> <new>\n')
        return 2
      }
      const out = renameSource(repoRoot, from, to)
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`)
      return 0
    }

    case 'show': {
      const fp = positional[1]
      if (!fp) {
        process.stderr.write('show: needs a fingerprint\n')
        return 2
      }
      const entry = loadLedger(repoRoot).entries.find(e => e.fingerprint === fp || e.fingerprint.startsWith(fp))
      if (!entry) {
        process.stderr.write(`show: no entry matching \`${fp}\`\n`)
        return 1
      }
      process.stdout.write(`${JSON.stringify(entry, null, 2)}\n`)
      return 0
    }

    case 'set': {
      const fps = (positional.slice(1).join(',') || '').split(',').map(s => s.trim()).filter(Boolean)
      if (!fps.length) {
        process.stderr.write('set: needs at least one fingerprint\n')
        return 2
      }
      if (!flags.state) {
        process.stderr.write(`set: needs --state=<${STATES.join('|')}>\n`)
        return 2
      }
      const text = k => (typeof flags[k] === 'string' ? flags[k] : undefined)
      const out = setState(repoRoot, fps, flags.state, text('note'), {
        commit: text('commit'), branch: text('branch'), worktree: text('worktree'), partial: text('partial'),
      })
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`)
      return out.missing.length ? 1 : 0
    }

    case 'land': {
      const out = landPending(repoRoot, { dryRun: Boolean(flags['dry-run']) })
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`)
      return 0
    }

    case 'latest': {
      const run = latestRun(repoRoot, flags.source === true ? undefined : flags.source)
      if (!run) {
        process.stderr.write('latest: no archived runs\n')
        return 1
      }
      if (flags.format === 'table') {
        const o = run.outcome || {}
        process.stdout.write(`Run ${o.runId} (${o.source}, scope=${o.scope || 'n/a'})\n\n`)
        for (const bucket of ['new', 'regression', 'repeat', 'pending', 'partial', 'unsettled', 'suppressed']) {
          const rows = (o[bucket] || []).map(f => [f.fingerprint, f.severity, `${f.file}:${f.line}`, f.title])
          process.stdout.write(`${bucket.toUpperCase()} (${(o[bucket] || []).length})\n${table(rows, ['FINGERPRINT', 'SEV', 'LOCATION', 'TITLE'])}\n\n`)
        }
      } else {
        process.stdout.write(`${JSON.stringify(run, null, 2)}\n`)
      }
      return 0
    }

    case 'stats': {
      // Accepts the same filters as `list`, so a caller can ask "what is
      // actionable right now" (--state=new) rather than "what exists ever".
      const entries = queryEntries(repoRoot, {
        state: flags.state,
        severity: flags.severity,
        source: flags.source,
        effort: flags.effort,
      })
      const tally = (key, fallback) => {
        const out = {}
        for (const e of entries) {
          const k = e[key] || fallback
          out[k] = (out[k] || 0) + 1
        }
        return out
      }
      process.stdout.write(`${JSON.stringify({
        total: entries.length,
        byState: tally('state', 'unknown'),
        bySeverity: tally('severity', 'UNKNOWN'),
        byEffort: tally('effort', 'unrecorded'),
        bySource: tally('source', 'unknown'),
      }, null, 2)}\n`)
      return 0
    }

    default:
      process.stderr.write(`Unknown command \`${command}\`.\n\n${HELP}`)
      return 2
  }
}

// Only run the CLI when invoked directly, so tests can import the module.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    process.exit(main(process.argv.slice(2)))
  } catch (err) {
    process.stderr.write(`${err.message}\n`)
    process.exit(1)
  }
}
