#!/usr/bin/env node
// Live progress viewer for a background Workflow run (debug-code-bughunt et al).
//
// Why this exists: a workflow's log() narrator lines render in the terminal
// `/workflows` progress tree, which does not exist in the VSCode extension. The
// run itself always writes a journal + per-agent transcripts to disk, so this
// reconstructs the same picture from those files. Read-only: it never writes to
// the run directory and is safe to run against an in-flight workflow.
//
//   node progress.mjs                # newest run for this project
//   node progress.mjs --watch        # refresh every 5s
//   node progress.mjs --watch=15     # refresh every 15s
//   node progress.mjs --run wf_9e17  # a specific run (prefix ok)
//   node progress.mjs --json         # machine-readable snapshot
//
// Needs Node 18+. No dependencies.

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

// --- CLI ---------------------------------------------------------------------

const argv = process.argv.slice(2)
const flag = (name) => {
  const hit = argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`))
  if (!hit) return null
  const eq = hit.indexOf('=')
  return eq === -1 ? true : hit.slice(eq + 1)
}
const asJson = !!flag('json')
const runFilter = typeof flag('run') === 'string' ? flag('run') : null
const watchRaw = flag('watch')
const watchSecs = watchRaw === null ? 0 : Math.max(2, Number(watchRaw === true ? 5 : watchRaw) || 5)

if (flag('help')) {
  process.stdout.write(
    [
      'Live progress for a background Workflow run.',
      '',
      '  --run <id>     run id or prefix (default: newest for this project)',
      '  --watch[=sec]  refresh every sec seconds (default 5)',
      '  --json         emit a JSON snapshot instead of a table',
      '',
    ].join('\n'),
  )
  process.exit(0)
}

// --- Locating the run --------------------------------------------------------

// Claude Code stores per-project state under ~/.claude/projects/<cwd-with-slashes-as-dashes>/
// <session-uuid>/subagents/workflows/<runId>/. The session uuid is unknown here, so
// glob every session of this project and take the most recently touched run.
function findRunDirs() {
  const slug = process.cwd().replace(/\//g, '-')
  const projectDir = path.join(os.homedir(), '.claude', 'projects', slug)
  if (!fs.existsSync(projectDir)) return []
  const out = []
  for (const session of safeReaddir(projectDir)) {
    const wfDir = path.join(projectDir, session, 'subagents', 'workflows')
    for (const run of safeReaddir(wfDir)) {
      if (!run.startsWith('wf_')) continue
      const dir = path.join(wfDir, run)
      const journal = path.join(dir, 'journal.jsonl')
      if (!fs.existsSync(journal)) continue
      out.push({ runId: run, dir, mtime: fs.statSync(journal).mtimeMs })
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime)
}

function safeReaddir(dir) {
  try {
    return fs.readdirSync(dir)
  } catch {
    return []
  }
}

// --- Cheap head/tail reads (agent transcripts reach tens of MB) ---------------

// The first line holds the whole prompt, which for a scanner runs well past
// 100 KB, so read in chunks until the newline rather than guessing a size.
function readFirstLine(file, chunkSize = 65536, cap = 4 * 1024 * 1024) {
  let fd
  try {
    fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(chunkSize)
    let text = ''
    let pos = 0
    while (pos < cap) {
      const n = fs.readSync(fd, buf, 0, chunkSize, pos)
      if (n <= 0) break
      const chunk = buf.subarray(0, n).toString('utf8')
      const nl = chunk.indexOf('\n')
      if (nl !== -1) return text + chunk.slice(0, nl)
      text += chunk
      pos += n
    }
    return text
  } catch {
    return ''
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

function readTail(file, bytes = 65536) {
  let fd
  try {
    const size = fs.statSync(file).size
    const start = Math.max(0, size - bytes)
    fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(Math.min(bytes, size))
    const n = fs.readSync(fd, buf, 0, buf.length, start)
    return buf.subarray(0, n).toString('utf8')
  } catch {
    return ''
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

const lastJsonLine = (text) => {
  const lines = text.split('\n').filter((l) => l.trim())
  for (let i = lines.length - 1; i >= 0; i--) {
    const j = parseJson(lines[i])
    if (j) return j
  }
  return null
}

function parseJson(s) {
  try {
    return JSON.parse(s)
  } catch {
    return null
  }
}

// --- Deriving a human label from an agent's prompt ---------------------------

// The workflow gives each agent() a label, but labels are not persisted to disk.
// They are recoverable from the prompt, which is the first line of the transcript.
function labelFor(prompt) {
  const discovery = prompt.match(/OPEN-ENDED DISCOVERY \(fresh eyes, angle = ([\w-]+)\)/)
  if (discovery) return { phase: 'Discovery', label: `discover:${discovery[1]}` }

  const lens = prompt.match(/^LENS = ([\w-]+)\./m)
  if (lens) {
    const target = prompt.match(/^file: (.+?):(\d+)$/m)
    const where = target ? `${path.basename(target[1])}:${target[2]}` : '?'
    return { phase: 'Verify', label: `verify:${lens[1]}:${where}` }
  }

  const subsystem = prompt.match(/## Your subsystem: (.+)/)
  if (subsystem) {
    const text = subsystem[1].split(/[.(]/)[0].trim()
    return { phase: 'Scan', label: `scan:${truncate(text, 46)}` }
  }
  return { phase: 'Other', label: 'agent' }
}

// --- Liveness: what is this agent doing right now ----------------------------

// An agent killed by a terminal API error (rate/session limit) stays "started,
// never returned" in the journal forever. Its last transcript entry carries the
// reason, which is the only on-disk signal separating dead from slow.
const FATAL_PATTERNS = [/hit your session limit/i, /rate limit/i, /usage limit/i, /Claude Code is unable/i]

function fatalReasonOf(entry) {
  if (!entry) return null
  const content = entry.message?.content
  const text =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content
            .filter((b) => b.type === 'text')
            .map((b) => b.text)
            .join(' ')
        : ''
  if (!text) return null
  return FATAL_PATTERNS.some((p) => p.test(text)) ? truncate(text.trim().replace(/\s+/g, ' '), 46) : null
}

function activityOf(entry) {
  if (!entry || entry.type !== 'assistant') return null
  const content = entry.message?.content
  if (!Array.isArray(content)) return null
  for (let i = content.length - 1; i >= 0; i--) {
    const block = content[i]
    if (block.type === 'tool_use') {
      const input = block.input || {}
      const target = input.file_path || input.pattern || input.command || input.query || ''
      return truncate(`${block.name}${target ? ` ${path.basename(String(target))}` : ''}`, 40)
    }
    if (block.type === 'text' && block.text.trim()) return truncate(block.text.trim().replace(/\s+/g, ' '), 40)
  }
  return null
}

// --- Snapshot ----------------------------------------------------------------

function snapshot(run) {
  const journalPath = path.join(run.dir, 'journal.jsonl')
  const events = fs
    .readFileSync(journalPath, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map(parseJson)
    .filter(Boolean)

  const order = []
  const results = new Map()
  for (const e of events) {
    if (e.type === 'started' && !order.includes(e.agentId)) order.push(e.agentId)
    if (e.type === 'result') results.set(e.agentId, e.result)
  }

  const now = Date.now()
  const agents = order.map((agentId) => {
    const file = path.join(run.dir, `agent-${agentId}.jsonl`)
    const head = parseJson(readFirstLine(file))
    const prompt = typeof head?.message?.content === 'string' ? head.message.content : ''
    const { phase, label } = labelFor(prompt)

    const started = head?.timestamp ? Date.parse(head.timestamp) : null
    const tailEntry = lastJsonLine(readTail(file))
    const lastSeen = tailEntry?.timestamp ? Date.parse(tailEntry.timestamp) : started

    const done = results.has(agentId)
    const result = results.get(agentId)
    return {
      agentId,
      phase,
      label,
      done,
      fatal: done ? null : fatalReasonOf(tailEntry),
      // Elapsed freezes at the last transcript entry once an agent has returned.
      elapsedMs: started ? (done ? (lastSeen ?? started) - started : now - started) : null,
      idleMs: done || !lastSeen ? null : now - lastSeen,
      lastSeen,
      outcome: describeOutcome(phase, result),
      activity: done ? null : activityOf(tailEntry),
    }
  })

  markSuperseded(agents)
  return { runId: run.runId, dir: run.dir, journalMtime: run.mtime, agents }
}

// A resumed run reuses the same journal, so agents killed with the previous
// process sit in it forever as "started, never returned". They are recognisable
// because the resume relaunched the same label: the earlier, still-unfinished
// copy is dead, not slow. Without this they inflate every in-flight count.
function markSuperseded(agents) {
  const finished = new Set()
  const latestLive = new Map()
  for (const a of agents) {
    if (a.label === 'agent') continue // unparsed label: not a reliable identity
    if (a.done) {
      finished.add(a.label)
      continue
    }
    const prev = latestLive.get(a.label)
    if (!prev || (a.lastSeen ?? 0) > (prev.lastSeen ?? 0)) latestLive.set(a.label, a)
  }
  for (const a of agents) {
    if (a.done || a.label === 'agent') continue
    // Dead if the resume already got a result for this label, or if a newer
    // copy of it is running.
    if (finished.has(a.label) || latestLive.get(a.label) !== a) a.superseded = true
  }
}

function describeOutcome(phase, result) {
  if (result === undefined) return null
  if (result === null) return 'no result (died or skipped)'
  if (phase === 'Verify') {
    if (typeof result.verdict === 'string') return result.verdict === 'confirmed' ? 'CONFIRMED' : result.verdict
    if (typeof result.refuted === 'boolean') return result.refuted ? 'refuted' : 'CONFIRMED'
    return 'verdict'
  }
  const n = Array.isArray(result.findings) ? result.findings.length : null
  if (n !== null) {
    const gaps = Array.isArray(result.coverage?.not_reached) ? result.coverage.not_reached.length : 0
    return `${n} candidate${n === 1 ? '' : 's'}${gaps ? ` · ${gaps} gap${gaps === 1 ? '' : 's'}` : ''}`
  }
  return 'done'
}

// --- Rendering ---------------------------------------------------------------

const PHASE_ORDER = ['Scan', 'Discovery', 'Verify', 'Other']

function render(snap) {
  const lines = []
  const stale = Math.round((Date.now() - snap.journalMtime) / 1000)
  lines.push(`\x1b[1m${snap.runId}\x1b[0m  ·  journal last written ${fmtDuration(stale * 1000)} ago`)
  lines.push('')

  const isDead = (a) => a.superseded || a.fatal
  for (const phase of PHASE_ORDER) {
    const inPhase = snap.agents.filter((a) => a.phase === phase)
    const group = inPhase.filter((a) => !isDead(a))
    const dropped = inPhase.filter((a) => a.superseded && !a.fatal).length
    const failed = inPhase.filter((a) => a.fatal).length
    if (!group.length && !dropped && !failed) continue
    const done = group.filter((a) => a.done).length
    lines.push(
      `\x1b[1m${phase}\x1b[0m  ${bar(done, group.length)}  ${done}/${group.length}` +
        (dropped ? `  \x1b[90m(+${dropped} abandoned on resume)\x1b[0m` : '') +
        (failed ? `  \x1b[31m(+${failed} died: ${truncate(inPhase.find((a) => a.fatal).fatal, 34)})\x1b[0m` : ''),
    )
    for (const a of group) {
      const icon = a.done ? (a.outcome?.startsWith('no result') ? '\x1b[31m✗\x1b[0m' : '\x1b[32m✓\x1b[0m') : '\x1b[33m⟳\x1b[0m'
      const right = a.done
        ? a.outcome
        : [a.activity, a.idleMs !== null && a.idleMs > 90_000 ? `\x1b[33midle ${fmtDuration(a.idleMs)}\x1b[0m` : null]
            .filter(Boolean)
            .join('  ')
      lines.push(`  ${icon} ${pad(a.label, 44)} ${pad(fmtDuration(a.elapsedMs), 7)} ${right || ''}`.trimEnd())
    }
    lines.push('')
  }

  const running = snap.agents.filter((a) => !a.done && !isDead(a)).length
  const deadCount = snap.agents.filter((a) => a.fatal).length
  lines.push(running ? `${running} agent(s) still running.` : 'All live agents have returned.')
  if (deadCount) lines.push(`\x1b[31m${deadCount} agent(s) died on a terminal error — resume the run to re-run them.\x1b[0m`)
  return lines.join('\n')
}

function bar(done, total, width = 16) {
  const filled = total ? Math.round((done / total) * width) : 0
  return `\x1b[32m${'█'.repeat(filled)}\x1b[0m${'░'.repeat(width - filled)}`
}

function fmtDuration(ms) {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return '?'
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`
}

// Pad on display width, ignoring ANSI escapes (labels here are plain ASCII).
const pad = (s, n) => (s.length >= n ? s : s + ' '.repeat(n - s.length))
const truncate = (s, n) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`)

// --- Main --------------------------------------------------------------------

function pickRun() {
  const runs = findRunDirs()
  if (!runs.length) return null
  if (!runFilter) return runs[0]
  return runs.find((r) => r.runId === runFilter || r.runId.startsWith(runFilter)) || null
}

function once() {
  const run = pickRun()
  if (!run) {
    const msg = runFilter ? `No workflow run matching "${runFilter}".` : 'No workflow runs found for this project.'
    if (asJson) process.stdout.write(`${JSON.stringify({ error: msg })}\n`)
    else process.stderr.write(`${msg}\n`)
    process.exit(1)
  }
  const snap = snapshot(run)
  if (asJson) process.stdout.write(`${JSON.stringify(snap, null, 2)}\n`)
  else process.stdout.write(`${render(snap)}\n`)
  return snap
}

if (watchSecs) {
  const tick = () => {
    process.stdout.write('\x1b[2J\x1b[H')
    const snap = once()
    if (snap.agents.length && snap.agents.every((a) => a.done)) {
      process.stdout.write('\nNo agents in flight — stopping watch.\n')
      process.exit(0)
    }
  }
  tick()
  setInterval(tick, watchSecs * 1000)
} else {
  once()
}
