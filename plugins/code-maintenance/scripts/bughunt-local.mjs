#!/usr/bin/env node
/**
 * Local driver for the debug-code-bughunt workflow, for sessions that have no
 * Workflow tool (IDE extension, SDK hosts, some CLI builds).
 *
 * HOW IT STAYS FAITHFUL
 * It runs the SAME engine file (../workflows/debug-code-bughunt.js) in
 * Node, with the workflow globals shimmed. `agent()` is backed by a run
 * directory: an agent whose result file exists returns that result, an agent
 * without one becomes a JOB (its exact prompt written to a brief file) and its
 * promise never settles. Each `step` replays the engine from the top; when it
 * stalls, `step` prints the pending jobs. The calling session runs those with
 * its Agent tool (each agent writes its JSON result file), then calls `step`
 * again. Prompts, dedup, the evidence gate, the 2-of-3 vote and ranking are the
 * workflow's own code, so there is nothing here to drift out of sync.
 *
 * Results are schema-checked exactly like the Workflow tool's StructuredOutput:
 * an invalid result is set aside and the job is re-issued with the errors
 * appended. A job that produces nothing after MAX_ATTEMPTS resolves to null,
 * which the engine already treats as a failed agent.
 *
 *   node bughunt-local.mjs init --args <args.json> [--root <dir>]
 *        -> {"dir": "<run dir>"}
 *   node bughunt-local.mjs step --dir <run dir>
 *        -> {"status":"pending","round":N,"jobs":[{id,label,model,brief,result}]}
 *        -> {"status":"done","result":"<run dir>/result.json","stats":{...}}
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const MAX_ATTEMPTS = 2
const DEFAULT_WORKFLOW = join(dirname(fileURLToPath(import.meta.url)), '..', 'workflows', 'debug-code-bughunt.js')

function parseFlags(argv) {
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const eq = a.indexOf('=')
    if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1)
    else flags[a.slice(2)] = (argv[i + 1] && !argv[i + 1].startsWith('--')) ? argv[++i] : true
  }
  return flags
}

function readJson(p, fallback) {
  if (!existsSync(p)) {
    if (fallback !== undefined) return fallback
    throw new Error('missing file: ' + p)
  }
  return JSON.parse(readFileSync(p, 'utf8'))
}

function writeJson(p, v) {
  writeFileSync(p, JSON.stringify(v, null, 2) + '\n')
}

// ---------------------------------------------------------------------------
// Minimal JSON Schema check, covering what the engine's schemas use:
// type (incl. unions), enum, required, properties, additionalProperties:false,
// items, minimum, maximum.
// ---------------------------------------------------------------------------

function isType(t, v) {
  switch (t) {
    case 'string': return typeof v === 'string'
    case 'number': return typeof v === 'number' && Number.isFinite(v)
    case 'integer': return Number.isInteger(v)
    case 'boolean': return typeof v === 'boolean'
    case 'null': return v === null
    case 'array': return Array.isArray(v)
    case 'object': return v !== null && typeof v === 'object' && !Array.isArray(v)
    default: return true
  }
}

function validate(schema, v, at = '$', errs = []) {
  const types = Array.isArray(schema.type) ? schema.type : (schema.type ? [schema.type] : [])
  if (types.length && !types.some(t => isType(t, v))) {
    errs.push(at + ': expected ' + types.join('|') + ', got ' + (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v))
    return errs
  }
  if (schema.enum && !schema.enum.includes(v)) errs.push(at + ': must be one of ' + schema.enum.join(', '))
  if (typeof v === 'number') {
    if (schema.minimum !== undefined && v < schema.minimum) errs.push(at + ': below minimum ' + schema.minimum)
    if (schema.maximum !== undefined && v > schema.maximum) errs.push(at + ': above maximum ' + schema.maximum)
  }
  if (Array.isArray(v) && schema.items) v.forEach((x, i) => validate(schema.items, x, at + '[' + i + ']', errs))
  if (isType('object', v) && schema.properties) {
    for (const k of schema.required || []) if (!(k in v)) errs.push(at + '.' + k + ': required')
    for (const [k, x] of Object.entries(v)) {
      if (schema.properties[k]) validate(schema.properties[k], x, at + '.' + k, errs)
      else if (schema.additionalProperties === false) errs.push(at + '.' + k + ': property not allowed')
    }
  }
  return errs
}

// ---------------------------------------------------------------------------
// Briefs
// ---------------------------------------------------------------------------

function jobId(label, prompt, model) {
  const slug = String(label || 'agent').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60)
  const hash = createHash('sha1').update(String(model || '') + '\0' + prompt).digest('hex').slice(0, 8)
  return slug + '-' + hash
}

function renderBrief(prompt, schema, resultPath, priorErrors) {
  const body = prompt.replace(/via (?:the )?StructuredOutput(?: tool)?/g, 'by writing the JSON result file described under "## Output" below')
  let out = body
  if (priorErrors && priorErrors.length) {
    out += '\n\n## Your previous result was rejected\nIt failed schema validation:\n' +
      priorErrors.slice(0, 20).map(e => '- ' + e).join('\n') +
      '\nRedo the task and write a result that validates.'
  }
  out += '\n\n## Output\n' +
    'There is no StructuredOutput tool in this run. When you are done, use the Write tool to write ONE JSON object to:\n\n' +
    '    ' + resultPath + '\n\n' +
    'Raw JSON only (no markdown fence, no comments). It must validate against this JSON Schema, including `required` and `additionalProperties: false`:\n\n' +
    '```json\n' + JSON.stringify(schema || {}, null, 2) + '\n```\n\n' +
    'If you cannot complete the task at all, write `{"_failed": "<one-line reason>"}` to that path instead.\n' +
    'Your final reply should be one line (e.g. "DONE: 2 findings"); the file is what gets read, not your reply.\n'
  return out
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function cmdInit(flags) {
  if (!flags.args || flags.args === true) throw new Error('init needs --args <args.json>')
  const args = readJson(resolve(String(flags.args)))
  if (!args.profile || !Array.isArray(args.profile.scanners) || !args.profile.scanners.length) {
    throw new Error('args.profile.scanners is empty: run `profile.mjs index --json` and pass it as args.profile')
  }
  const root = (flags.root && flags.root !== true) ? resolve(String(flags.root))
    : (process.platform === 'win32' ? tmpdir() : '/tmp')
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const dir = join(root, 'debug-code-bughunt', basename(process.cwd()) + '-' + stamp)
  mkdirSync(join(dir, 'briefs'), { recursive: true })
  mkdirSync(join(dir, 'results'), { recursive: true })
  writeJson(join(dir, 'args.json'), args)
  writeJson(join(dir, 'state.json'), { round: 0, attempts: {}, workflow: String(flags.workflow && flags.workflow !== true ? resolve(String(flags.workflow)) : DEFAULT_WORKFLOW) })
  process.stdout.write(JSON.stringify({ dir }) + '\n')
}

async function cmdStep(flags) {
  if (!flags.dir || flags.dir === true) throw new Error('step needs --dir <run dir>')
  const dir = resolve(String(flags.dir))
  const args = readJson(join(dir, 'args.json'))
  const state = readJson(join(dir, 'state.json'))
  const logPath = join(dir, 'engine.log')
  writeFileSync(logPath, '')

  const log = msg => appendFileSync(logPath, String(msg) + '\n')
  const phase = title => log('== ' + title)
  const parallel = thunks => Promise.all(thunks.map(t =>
    Promise.resolve().then(t).catch(e => { log('agent error: ' + (e && e.message || e)); return null })
  ))

  const jobs = []
  const never = new Promise(() => {})

  function queue(id, prompt, opts, priorErrors) {
    const resultPath = join(dir, 'results', id + '.json')
    const attempts = state.attempts[id] || 0
    if (attempts >= MAX_ATTEMPTS) {
      writeJson(resultPath, { _failed: 'no valid result after ' + attempts + ' attempts' })
      log('giving up on ' + id + ' after ' + attempts + ' attempts')
      return Promise.resolve(null)
    }
    state.attempts[id] = attempts + 1
    const briefPath = join(dir, 'briefs', id + '.md')
    writeFileSync(briefPath, renderBrief(prompt, opts.schema, resultPath, priorErrors))
    jobs.push({ id, label: opts.label || id, model: opts.model || 'sonnet', phase: opts.phase || '', brief: briefPath, result: resultPath, retry: attempts > 0 })
    return never
  }

  function agent(prompt, opts = {}) {
    const id = jobId(opts.label, prompt, opts.model)
    const resultPath = join(dir, 'results', id + '.json')
    if (!existsSync(resultPath)) return queue(id, prompt, opts, null)
    let parsed
    let errors = []
    try { parsed = JSON.parse(readFileSync(resultPath, 'utf8')) } catch (e) { errors = ['not valid JSON: ' + e.message] }
    if (!errors.length && parsed && typeof parsed === 'object' && '_failed' in parsed) {
      log('agent ' + id + ' failed: ' + parsed._failed)
      return Promise.resolve(null)
    }
    if (!errors.length && opts.schema) errors = validate(opts.schema, parsed)
    if (!errors.length) return Promise.resolve(parsed)
    renameSync(resultPath, resultPath.replace(/\.json$/, '.invalid-' + Date.now() + '.json'))
    log('rejected ' + id + ': ' + errors.slice(0, 3).join('; '))
    return queue(id, prompt, opts, errors)
  }

  const src = readFileSync(state.workflow || DEFAULT_WORKFLOW, 'utf8')
    .replace(/^export\s+const\s+meta\s*=/m, 'const meta =')
  const AsyncFunction = (async () => {}).constructor
  const engine = new AsyncFunction('args', 'agent', 'parallel', 'log', 'phase', src)

  let finished = false
  let result
  let failure
  engine(args, agent, parallel, log, phase).then(
    r => { finished = true; result = r },
    e => { finished = true; failure = e },
  )
  // Cached agents resolve as microtasks and pending ones never settle, so a few
  // macrotask turns are enough for the replay to reach its stall point.
  for (let i = 0; i < 5 && !finished; i++) await new Promise(r => setTimeout(r, 0))

  if (failure) {
    writeJson(join(dir, 'state.json'), state)
    throw failure
  }
  if (finished) {
    writeJson(join(dir, 'state.json'), state)
    const out = join(dir, 'result.json')
    writeJson(out, result)
    process.stdout.write(JSON.stringify({ status: 'done', result: out, log: logPath, stats: result && result.stats }) + '\n')
    return
  }
  if (!jobs.length) {
    throw new Error('engine stalled with no pending jobs; see ' + logPath)
  }
  state.round = (state.round || 0) + 1
  writeJson(join(dir, 'state.json'), state)
  process.stdout.write(JSON.stringify({ status: 'pending', round: state.round, log: logPath, jobs }, null, 1) + '\n')
}

const [cmd, ...rest] = process.argv.slice(2)
const flags = parseFlags(rest)
try {
  if (cmd === 'init') cmdInit(flags)
  else if (cmd === 'step') await cmdStep(flags)
  else {
    process.stderr.write('usage: bughunt-local.mjs init --args <args.json> [--root <dir>] | step --dir <run dir>\n')
    process.exit(2)
  }
} catch (e) {
  process.stderr.write('bughunt-local: ' + (e && e.message || e) + '\n')
  process.exit(1)
}
