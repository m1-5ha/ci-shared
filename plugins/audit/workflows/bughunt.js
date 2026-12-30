export const meta = {
  name: 'bughunt',
  description: 'Stack-agnostic parallel bug hunt driven by a per-repo profile: full-read specialists, then one independent validator per finding (find -> validate -> rank)',
  whenToUse: 'Invoked by the /audit:bugs slash command after it resolves scope and loads the repo profile. Pass args.profile (from `profile.mjs index --json`), plus optional args.scanners / args.scopeNote / args.scopeLabel / args.suppressionPrompt / args.discoveryRuns.',
  phases: [
    { title: 'Scan', detail: 'in-scope specialists read their subsystem in full, in parallel' },
    { title: 'Discovery', detail: 'open-ended fresh-eyes passes that look BEYOND the profile checklist' },
    { title: 'Verify', detail: 'one independent validator per unique finding: confirmed / refuted / uncertain' },
  ],
}

// ===========================================================================
// This script is the ENGINE. It contains ZERO knowledge of any specific repo.
//
// Everything stack-specific arrives in `args.profile`, which the slash command
// produced with `profile.mjs index --json` from the audited repo's
// `.claude/audit/profile.md`. Agents read their own profile section from disk,
// so the brief stays byte-exact.
//
// Design. The losses of a bug hunt are in the filter, not the finders: a high
// confidence bar, "refute when uncertain", a quote gate that fails on
// whitespace, and a reachability lens that refutes anything it cannot map to a
// button all throw away real bugs. So:
//   - finders read their primary files in full before grepping;
//   - finders report at confidence >= 0.6 and park the rest as `leads`;
//   - ONE validator per finding (Opus, medium) re-derives the bug from the code
//     and answers confirmed / refuted / uncertain, with a corrected severity;
//   - `uncertain` is surfaced, never silently discarded.
// ===========================================================================

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const FINDING_SCHEMA_PROPS = {
  severity: { type: 'string', enum: ['CRITICAL', 'HIGH', 'MEDIUM'] },
  class: { type: 'string', enum: ['bug', 'security', 'perf'] },
  category: { type: 'string', description: 'one of the categories listed in your scanner section, or a precise short label' },
  file: { type: 'string', description: 'exact repo-relative path' },
  line: { type: 'integer' },
  symbol: { type: 'string', description: 'the enclosing declaration (function/class/method) containing the defect; the ledger fingerprints on it' },
  code_path: { type: 'string', description: 'Caller.method() -> Callee.method() -> exact_breaking_call() that you actually traced' },
  title: { type: 'string' },
  problem: { type: 'string', description: '2-4 sentences: what the code does and why it is wrong' },
  reproduction: { type: 'string', description: 'concrete trigger -> concrete bad outcome, via a real user action, event or input' },
  suggested_fix: { type: 'string', description: 'one or two sentences' },
  evidence: {
    type: 'array',
    description: '1-4 code quotes of 2-8 lines copied from the file; include the second location when the bug spans two places',
    items: {
      type: 'object',
      properties: { quote: { type: 'string' }, ref: { type: 'string', description: 'file:line' } },
      required: ['quote', 'ref'],
      additionalProperties: false,
    },
  },
  guards_checked: {
    type: 'array',
    description: 'guards/mitigations you checked (file:line) and why each does NOT prevent this bug',
    items: {
      type: 'object',
      properties: { guard_ref: { type: 'string' }, why_insufficient: { type: 'string' } },
      required: ['guard_ref', 'why_insufficient'],
      additionalProperties: false,
    },
  },
  confidence: { type: 'number', minimum: 0, maximum: 1, description: 'probability this is a real, reachable defect; report >= 0.6, park lower ones as leads' },
  novel_category: { type: ['string', 'null'], description: 'DISCOVERY agents only: name the bug TYPE if no profile invariant covers it. Structured scanners pass null.' },
}

const FINDING_REQUIRED = ['severity', 'class', 'category', 'file', 'line', 'symbol', 'code_path', 'title', 'problem', 'reproduction', 'suggested_fix', 'evidence', 'guards_checked', 'confidence', 'novel_category']

const SCAN_SCHEMA = {
  type: 'object',
  properties: {
    findings: {
      type: 'array',
      description: 'up to 12 traced findings, ranked by severity. May be empty.',
      items: { type: 'object', properties: FINDING_SCHEMA_PROPS, required: FINDING_REQUIRED, additionalProperties: false },
    },
    leads: {
      type: 'array',
      description: 'up to 5 suspicious spots you could not trace fully. One line each. Not verified, not recorded.',
      items: {
        type: 'object',
        properties: { ref: { type: 'string', description: 'file:line' }, note: { type: 'string' } },
        required: ['ref', 'note'],
        additionalProperties: false,
      },
    },
    coverage: {
      type: 'object',
      properties: {
        files_read_fully: { type: 'array', items: { type: 'string' } },
        journeys_traced: { type: 'array', items: { type: 'string' } },
        not_reached: { type: 'array', items: { type: 'string' }, description: 'files/journeys you did NOT cover and why' },
      },
      required: ['files_read_fully', 'journeys_traced', 'not_reached'],
      additionalProperties: false,
    },
    regressions: {
      type: 'array',
      description: 'verdicts for the regression keys your scanner section lists (empty if none)',
      items: { type: 'object', properties: { key: { type: 'string' }, status: { type: 'string', enum: ['clean', 'suspicious'] }, ref: { type: 'string' } }, required: ['key', 'status', 'ref'], additionalProperties: false },
    },
    profile_gaps: {
      type: 'array',
      description: 'where your profile section is wrong or stale (missing file, outgrown invariant, unmentioned area). Empty is fine.',
      items: { type: 'string' },
    },
  },
  required: ['findings', 'leads', 'coverage', 'regressions', 'profile_gaps'],
  additionalProperties: false,
}

const VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['confirmed', 'refuted', 'uncertain'] },
    severity: { type: 'string', enum: ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'], description: 'your own severity after reading the code (LOW = real but minor)' },
    evidence_ok: { type: 'boolean', description: 'the cited code exists at (or near) the cited place and says what the claim says' },
    reason: { type: 'string', description: 'the decisive code reason, with file:line' },
    missed_guard_ref: { type: ['string', 'null'], description: 'file:line of a guard the finder missed, or null' },
  },
  required: ['verdict', 'severity', 'evidence_ok', 'reason', 'missed_guard_ref'],
  additionalProperties: false,
}

// ---------------------------------------------------------------------------
// Profile: the only source of repo knowledge
// ---------------------------------------------------------------------------

const profile = (args && args.profile) || {}
const profilePath = profile.path || '.claude/audit/profile.md'
const stack = profile.stack || 'unknown stack'
const targets = profile.targets || ''
const constraints = profile.constraints || ''
const neverFlag = profile.neverFlag || ''
const concurrencyModel = profile.concurrencyModel || ''
const severityNote = profile.severityNote || ''
const PROFILE_SCANNERS = Array.isArray(profile.scanners) ? profile.scanners : []

if (!PROFILE_SCANNERS.length) {
  throw new Error(
    'No scanners in args.profile. The engine is stack-agnostic and cannot invent subsystems.\n' +
    'Run `/audit:setup` in the target repo to create .claude/audit/profile.md, ' +
    'then re-run /audit:bugs.'
  )
}

const SHARED = `You are a code reviewer for this codebase: ${stack}${targets ? ` (runtime targets: ${targets})` : ''}.
Find real defects in your assigned area and prove each one from the source. Do not edit any file, do not run the app or the tests.

## Project context (read first)
1. In \`${profilePath}\`, read \`# Constraints\` and \`# Never flag\`.
2. Read the repo's \`CLAUDE.md\` and \`.claude/CLAUDE.md\` if present. A finding that contradicts a documented design decision is not a bug.
3. Uncommitted changes (\`git diff\`) are part of the code: review them too.
${constraints ? `\n## Constraints (an ungated violation IS a bug)\n${constraints}\n` : ''}${neverFlag ? `\n## Never flag (correct by design)\n${neverFlag}\n` : ''}${concurrencyModel ? `\n## Concurrency model (decides what counts as a race)\n${concurrencyModel}\n` : ''}
## What counts
1. **bug**: wrong behaviour reachable in normal use: crash, freeze, stuck state, data loss, wrong result, a leak that grows, a future that never completes, use after dispose, a result delivered twice.
2. **security**: secrets in logs, analytics, crash reports, URLs or exception text; weakened TLS trust; path traversal from server-provided names; unvalidated external input (deep link, QR, pairing, server response) reaching storage or the network; insecure secret storage.
3. **perf**: O(n^2) or O(n x total) work on large inputs, unbounded collections or caches, redundant network round trips, heavy synchronous work on the UI thread, repeated reads inside hot loops.
Not in scope: style, naming, dead code, duplication, missing tests, "could be simpler", theoretical issues with no trigger.

## Method
1. **Read your primary files in full** (long files in chunks of a few hundred lines) before you grep. Most real bugs here are state bugs (a flag set in one place, cleared in another, read across an await) that a grep-first pass never sees.
2. Trace each candidate end to end: who sets, who clears, who reads, and where the suspension points are. Confirm the failing path is reachable from a real user action, event or input.
3. Look for the guard that would prevent it (null/mounted check, early return, lock, debounce, cap, teardown guard, language-level serialisation). Record each one in \`guards_checked\`.

## Reporting
- Up to 12 findings, ranked by severity. Report at confidence >= 0.6. A few true findings beat many guesses; an empty list is fine.
- Something suspicious you could not trace fully goes in \`leads\` (max 5, one line), not in findings.
- \`symbol\` is the enclosing function/class/method; keep it precise.
- Evidence: copy 2-8 lines from the file as they are. An independent validator re-reads them.

## Severity
CRITICAL = ${severityNote || 'crash, data loss or corruption, or secret exposure, in normal use'}. HIGH = a leak, race, stuck state or wrong result a user will hit. MEDIUM = needs unusual timing, a large input or many sessions.

Return your result via the StructuredOutput tool: findings[], leads[], coverage{}, regressions[], profile_gaps[].`

function scannerPrompt(s, context) {
  return SHARED + `

## Your subsystem: ${s.label}
Your brief is the section of \`${profilePath}\` headed \`## scanner: ${s.key}\`, up to the next \`## scanner:\` heading: invariants to prove or disprove, journeys to trace, the file list. Read it in full before opening code. The files it calls primary are the ones you read in full.

Quick reference (the profile section wins if they differ):
- paths: ${(s.paths || []).join(', ') || '(see profile)'}
- categories: ${(s.categories || []).join(' | ') || '(see profile)'}
- regressions to return: ${(s.regressions || []).join(', ') || 'none'}

If your section names a file that no longer exists, or an invariant the code has outgrown, record it in \`profile_gaps\`.` + context
}

// ---------------------------------------------------------------------------
// Open-ended discovery: fresh-eyes passes that look BEYOND the profile
// ---------------------------------------------------------------------------

const DISCOVERY_ANGLES = [
  { key: 'session', hint: 'Trace one full user session end to end: cold start -> the primary workflow this product exists for -> an interruption (background, network loss, auth expiry) -> resume -> a settings change -> teardown. Walk the actual code at each hop.' },
  { key: 'edges-and-teardown', hint: 'Work the unhappy paths: empty/zero/null inputs, first/last item, offline/timeout, permission denied, disk full, and every catch/finally/dispose/teardown block. Look for swallowed errors, partial cleanup, and assumptions that break at the boundaries.' },
  { key: 'complexity', hint: 'Find the 3-4 longest or most branch-heavy functions in scope (deepest nesting, most suspension points) and read each one line by line. Report the worst concrete defect in each.' },
  { key: 'wildcard', hint: 'No assigned angle. Read whatever in scope looks most suspicious and report the most dangerous thing you can prove.' },
]

const coveredCategories = [...new Set(PROFILE_SCANNERS.flatMap(s => s.categories || []))]

function discoveryPrompt(angle, context) {
  return SHARED + `

## OPEN-ENDED DISCOVERY (fresh eyes, angle = ${angle.key})
You have no fixed checklist. The structured scanners already cover: ${coveredCategories.join(', ') || '(none declared)'}.
Your value is what they miss: prefer defects outside that list and set \`novel_category\` to a short name for the new bug type. A finding inside a covered category is still welcome, with novel_category null.

Angle: ${angle.hint}

Start where the angle points and follow the call chain across files freely; \`${profilePath}\` lists the subsystems if you want a map. Regressions to return: none.` + context
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function baseName(p) {
  const parts = String(p || '').split('/')
  return parts[parts.length - 1]
}

// Agents quote paths repo-relative, sometimes absolute: an absolute path matches
// the relative one it ends with. Two segments are not enough: a monorepo has many
// `src/index.ts`.
function sameFile(a, b) {
  const x = String(a || '').replace(/^\.\//, '')
  const y = String(b || '').replace(/^\.\//, '')
  return x === y || (x.startsWith('/') && x.endsWith('/' + y)) || (y.startsWith('/') && y.endsWith('/' + x))
}

// `Sync.push`, `push()` and `push` are one symbol, as in the ledger.
const bareSymbol = s => String(s || '').trim().replace(/\(.*\)$/, '').split('.').pop().toLowerCase()

// Same bug if two DIFFERENT agents report it in the same file with the same
// symbol and category, or within 8 lines with the same symbol or category. One
// agent's own findings are distinct by construction. A wrong merge loses a bug
// for good, a missed one costs one more validator: when in doubt, keep both.
// Keep the highest-confidence copy; remember every agent that reported it.
function dedupe(findings) {
  const kept = []
  for (const f of findings) {
    const twin = kept.find(g => {
      if (g.reportedBy.includes(f._agent) || !sameFile(g.file, f.file)) return false
      const symbol = Boolean(bareSymbol(f.symbol)) && bareSymbol(g.symbol) === bareSymbol(f.symbol)
      const category = g.category === f.category
      return (symbol && category) || (Math.abs((g.line || 0) - (f.line || 0)) <= 8 && (symbol || category))
    })
    if (!twin) { kept.push({ ...f, reportedBy: [f._agent] }); continue }
    const wins = (f.confidence || 0) > (twin.confidence || 0)
    const loser = wins ? twin : f
    const alsoReportedAs = [...(twin.alsoReportedAs || []), loser.title + ' (' + loser.category + ', line ' + loser.line + ')']
    const reportedBy = [...twin.reportedBy, f._agent]
    log('  merged: "' + loser.title + '" into "' + (wins ? f : twin).title + '"')
    Object.assign(twin, wins ? f : {}, { reportedBy, alsoReportedAs })
  }
  return kept
}

const SEV_RANK = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 }

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

// An empty list is an empty scope (a diff with no changed file), never a full scan.
if (args && Array.isArray(args.scanners) && !args.scanners.length) {
  throw new Error('args.scanners is empty: nothing is in scope. Omit it for a full scan.')
}

const requested = (args && Array.isArray(args.scanners) && args.scanners.length)
  ? PROFILE_SCANNERS.filter(s => args.scanners.includes(s.key))
  : PROFILE_SCANNERS
const scanners = requested.length ? requested : PROFILE_SCANNERS

if (args && Array.isArray(args.scanners) && args.scanners.length && !requested.length) {
  log('WARNING: none of the requested scanner keys [' + args.scanners.join(', ') +
      '] exist in the profile (which defines: ' + PROFILE_SCANNERS.map(s => s.key).join(', ') +
      '). Falling back to a FULL scan rather than scanning nothing.')
}

const unknownScanners = (args && Array.isArray(args.scanners) ? args.scanners : [])
  .filter(k => !PROFILE_SCANNERS.some(s => s.key === k))
if (unknownScanners.length && requested.length) {
  log('WARNING: scanner keys not in the profile, skipped: ' + unknownScanners.join(', '))
}

const scopeNote = (args && args.scopeNote) ? ('\n\n## SCOPE OVERRIDE\n' + args.scopeNote) : ''
const scopeLabel = (args && args.scopeLabel) || 'full'

// Token optimisation only: the ledger filters suppressed findings again at
// record time.
const suppressionBlock = (args && typeof args.suppressionPrompt === 'string') ? args.suppressionPrompt : ''
const scanContext = (suppressionBlock ? '\n\n' + suppressionBlock : '') + scopeNote

// A scoped run (diff or area) gets no discovery by default: the scanners
// already trace the changed files, and discovery wanders off scope.
const defaultDiscovery = scopeLabel === 'full' ? 2 : 0
const discoveryRuns = Math.max(0, Math.min(
  (args && Number.isInteger(args.discoveryRuns)) ? args.discoveryRuns : defaultDiscovery,
  DISCOVERY_ANGLES.length
))

log('Stack: ' + stack + ' · profile: ' + profilePath)
log('Scope: ' + scopeLabel + ' — scanners: ' + scanners.map(s => s.key).join(', ') +
  ' · discovery passes: ' + discoveryRuns + (suppressionBlock ? ' · suppression list supplied' : ''))

// PHASE 1: structured specialists + discovery, one barrier (dedup needs all).
phase('Scan')
const totalScanAgents = scanners.length + discoveryRuns
let scanDone = 0

const scanThunks = scanners.map(s => () =>
  agent(scannerPrompt(s, scanContext), {
    label: 'scan:' + s.key + ':' + s.label,
    phase: 'Scan',
    schema: SCAN_SCHEMA,
    model: 'opus',
    effort: 'medium',
  }).then(r => {
    scanDone++
    log('  [' + scanDone + '/' + totalScanAgents + '] scan ' + s.key + ' (' + s.label + ') → ' + ((r && r.findings || []).length) + ' finding(s), ' + ((r && r.leads || []).length) + ' lead(s)')
    return r ? { agent: s.key, ...r } : null
  })
)

const discoveryThunks = DISCOVERY_ANGLES.slice(0, discoveryRuns).map(angle => () =>
  agent(discoveryPrompt(angle, scanContext), {
    label: 'discover:' + angle.key,
    phase: 'Discovery',
    schema: SCAN_SCHEMA,
    model: 'opus',
    effort: 'medium',
  }).then(r => {
    scanDone++
    log('  [' + scanDone + '/' + totalScanAgents + '] discovery ' + angle.key + ' → ' + ((r && r.findings || []).length) + ' finding(s)')
    return r ? { agent: 'DISC-' + angle.key, ...r } : null
  })
)

log('Scanning: ' + totalScanAgents + ' agents (' + scanners.length + ' structured + ' + discoveryRuns + ' discovery)')
const scanResults = await parallel([...scanThunks, ...discoveryThunks])

const valid = scanResults.filter(Boolean)
const coverage = valid.map(r => ({ agent: r.agent, ...(r.coverage || {}) }))
const regressionsRaw = valid.flatMap(r => (r.regressions || []).map(x => ({ ...x, agent: r.agent })))
const profileGaps = valid.flatMap(r => (r.profile_gaps || []).map(g => ({ agent: r.agent, gap: g })))
const leads = valid.flatMap(r => (r.leads || []).map(l => ({ ...l, agent: r.agent })))
const rawFindings = valid.flatMap(r => (r.findings || []).map(f => ({ ...f, _agent: r.agent })))
const failedAgents = scanResults.length - valid.length
const agentKeys = [...scanners.map(s => s.key), ...DISCOVERY_ANGLES.slice(0, discoveryRuns).map(a => 'DISC-' + a.key)]
const failedAgentKeys = agentKeys.filter((_, i) => !scanResults[i])

log('Raw findings: ' + rawFindings.length + ' from ' + valid.length + ' agents' + (failedAgents ? ' (' + failedAgents + ' returned nothing)' : ''))

const unique = dedupe(rawFindings)
log('After dedup: ' + unique.length + ' unique -> validating')

// PHASE 2: one independent validator per finding.
phase('Verify')
let verifyDone = 0

function validate(f) {
  return agent(
    'You are an independent reviewer. Another agent claims the defect below. Decide on the merits, from the code, whether it is real.\n\n' +
    'LENS = validator. Re-derive the bug yourself: open the cited file(s), read the whole enclosing function and its callers, follow the code_path, and look for a guard the finder missed. ' +
    'Check that the evidence exists at or near the cited lines (whitespace and a few lines of drift are fine; invented code is not).\n' +
    '- confirmed: the defect is real and the trigger can really happen. Unusual timing, a large input or many sessions still count: that is MEDIUM, not refuted.\n' +
    '- refuted: the evidence is wrong, a guard prevents it, the path cannot be reached, or it contradicts a documented design.\n' +
    '- uncertain: you could not settle it from the code (say exactly what would settle it).\n' +
    'Set severity to your own judgement after reading (LOW = real but minor).\n\n' +
    'Codebase: ' + stack + (targets ? ' (targets: ' + targets + ')' : '') + '.\n' +
    (concurrencyModel ? 'Concurrency model: ' + concurrencyModel + '\n' : '') +
    'Check `' + profilePath + '` (`# Constraints`, `# Never flag`) and the repo\'s CLAUDE.md before ruling. Do not edit any file.\n' +
    'Finding callers: if the repo has a `.codegraph/` index, `codegraph callers <symbol>` (shell, about 0.2 s) lists them; it can miss dynamic dispatch (callbacks, providers, overrides), so confirm "no caller" with grep before you call a path unreachable.\n\n' +
    'CLAIM:\n' +
    'title: ' + f.title + '\n' +
    'severity: ' + f.severity + '   class: ' + (f.class || 'bug') + '   category: ' + f.category + '\n' +
    'file: ' + f.file + ':' + f.line + '\n' +
    'symbol: ' + (f.symbol || '(none given)') + '\n' +
    'code_path: ' + f.code_path + '\n' +
    'problem: ' + f.problem + '\n' +
    'reproduction: ' + f.reproduction + '\n' +
    (f.alsoReportedAs ? 'other agents described it as: ' + f.alsoReportedAs.join('; ') + ' (if one of these is a separate real defect, say so in `reason`)\n' : '') +
    'evidence: ' + JSON.stringify(f.evidence) + '\n' +
    'guards the finder checked: ' + JSON.stringify(f.guards_checked) + '\n\n' +
    'Return your verdict via StructuredOutput.',
    { label: 'verify:' + baseName(f.file) + ':' + f.line, phase: 'Verify', schema: VERDICT_SCHEMA, model: 'opus', effort: 'medium' }
  ).then(v => {
    verifyDone++
    const verdict = (v && v.verdict) || 'uncertain'
    const mark = verdict === 'confirmed' ? '✓ CONFIRMED' : verdict === 'refuted' ? '✗ refuted' : '? uncertain'
    log('  [' + verifyDone + '/' + unique.length + '] ' + mark + ' ' + baseName(f.file) + ':' + f.line + ' — ' + f.title)
    return { finding: f, vote: v || null, verdict }
  })
}

const judged = (await parallel(unique.map(f => () => validate(f)))).filter(Boolean)

// The validator's severity wins: it read the code with the claim in hand.
const withVerdict = j => ({
  ...j.finding,
  severity: (j.vote && j.vote.severity) || j.finding.severity,
  finderSeverity: j.finding.severity,
  _verdict: j.verdict,
  _validator: j.vote,
})

const rank = (a, b) => {
  const s = (SEV_RANK[a.severity] ?? 9) - (SEV_RANK[b.severity] ?? 9)
  if (s !== 0) return s
  const ca = (a.confidence || 0) + ((a.reportedBy && a.reportedBy.length > 1) ? 0.1 : 0)
  const cb = (b.confidence || 0) + ((b.reportedBy && b.reportedBy.length > 1) ? 0.1 : 0)
  return cb - ca
}

const confirmed = judged.filter(j => j.verdict === 'confirmed').map(withVerdict).sort(rank)
const uncertain = judged.filter(j => j.verdict === 'uncertain').map(withVerdict).sort(rank)
const refuted = judged.filter(j => j.verdict === 'refuted').map(j => ({
  file: j.finding.file, line: j.finding.line, title: j.finding.title,
  reason: j.vote ? j.vote.reason : '(validator returned nothing)',
}))

// Headline = confirmed CRITICAL/HIGH/MEDIUM, capped. Everything else confirmed
// (overflow and LOW) plus uncertain goes to alsoNoted, which the ledger records
// at tier also-noted, full fields kept so its fingerprint is stable.
const CAP = 10
const headline = confirmed.filter(f => f.severity !== 'LOW')
const shipped = headline.slice(0, CAP)
const alsoNoted = [...headline.slice(CAP), ...confirmed.filter(f => f.severity === 'LOW'), ...uncertain]

const fromDiscovery = f => (f.reportedBy || [f._agent]).some(a => String(a).startsWith('DISC-'))
const novelCandidates = confirmed
  .filter(f => fromDiscovery(f) && f.novel_category)
  .map(f => ({ novel_category: f.novel_category, file: f.file, line: f.line, title: f.title, severity: f.severity, shipped: shipped.includes(f) }))

log('Confirmed: ' + confirmed.length + ' (headline ' + shipped.length + ') · uncertain: ' + uncertain.length +
  ' · refuted: ' + refuted.length + ' · leads: ' + leads.length +
  (profileGaps.length ? ' · profile gaps: ' + profileGaps.length : ''))

return {
  scopeLabel,
  stack,
  profilePath,
  scannersRun: scanners.map(s => s.key).filter(k => !failedAgentKeys.includes(k)),
  failedAgentKeys,
  unknownScanners,
  discoveryRuns,
  suppressionsSupplied: Boolean(suppressionBlock),
  stats: {
    rawCandidates: rawFindings.length,
    fromDiscovery: rawFindings.filter(f => String(f._agent).startsWith('DISC-')).length,
    uniqueAfterDedup: unique.length,
    confirmed: confirmed.length,
    uncertain: uncertain.length,
    refuted: refuted.length,
    shipped: shipped.length,
    failedAgents,
    failedValidators: judged.filter(j => !j.vote).length + unique.length - judged.length,
  },
  shipped,
  alsoNoted,
  refuted,
  leads,
  novelCandidates,
  profileGaps,
  regressions: regressionsRaw,
  coverage,
}
