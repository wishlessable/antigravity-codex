import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { accessSync, constants } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, relative, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'

const windows = process.platform === 'win32'
const execFileAsync = promisify(execFile)
const jobs = new Map()
const waiting = new Map()
const protocolVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
let closing = false

const jobId = { type: 'string', description: 'The job_id returned by delegate.' }
const tools = [
  {
    name: 'delegate',
    description: 'Start a Google Antigravity CLI subtask when the user asks to involve Antigravity. Returns a job_id immediately. Use wait for the result.',
    inputSchema: {
      type: 'object',
      required: ['prompt', 'cwd'],
      additionalProperties: false,
      properties: {
        prompt: { type: 'string', minLength: 1, maxLength: 50000, description: 'Scoped task and acceptance criteria.' },
        cwd: { type: 'string', description: 'Absolute local path to the intended project or worktree.' },
        mode: {
          type: 'string', enum: ['review', 'edit'], default: 'review',
          description: 'Review and analysis by default. Choose edit only when the user authorizes Antigravity to change files.',
        },
        follow_up_to: jobId,
        timeout_seconds: { type: 'integer', minimum: 10, maximum: 3600, default: 900 },
      },
    },
    annotations: { openWorldHint: true },
  },
  {
    name: 'wait',
    description: 'Check an Antigravity job or wait briefly for its response. Repeat while status is running or stopping.',
    inputSchema: {
      type: 'object', required: ['job_id'], additionalProperties: false,
      properties: {
        job_id: jobId,
        wait_seconds: { type: 'integer', minimum: 0, maximum: 25, default: 25 },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'cancel',
    description: 'Stop an active Antigravity job. File changes already made by the job remain on disk.',
    inputSchema: {
      type: 'object', required: ['job_id'], additionalProperties: false,
      properties: { job_id: jobId },
    },
    annotations: { destructiveHint: false, idempotentHint: true },
  },
]

function findCli() {
  const name = windows ? 'agy.exe' : 'agy'
  const configured = process.env.AGY_PATH
  const dirs = (process.env.PATH ?? '').split(delimiter).map(dir => dir.replace(/^"|"$/g, ''))
  const candidates = dirs.filter(isAbsolute).map(dir => join(dir, name))
  if (windows && process.env.LOCALAPPDATA) {
    candidates.unshift(join(process.env.LOCALAPPDATA, 'agy', 'bin', name))
  }
  if (configured) {
    if (!isAbsolute(configured)) throw new Error('AGY_PATH must be an absolute path to agy.')
    candidates.splice(0, candidates.length, configured)
  } else {
    candidates.push(join(homedir(), '.local', 'bin', name))
  }
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // Try the next installation location.
    }
  }
  throw new Error(configured ? 'AGY_PATH is inaccessible. Check its value.' :
    'Antigravity CLI was not found. Install it from https://antigravity.google/download and sign in by running agy.')
}

async function cliEnvironment() {
  if (!windows || process.env.HTTPS_PROXY || process.env.https_proxy) return process.env
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const readProxy = [
    "$target = [uri]'https://oauth2.googleapis.com/token'",
    "$proxy = [Net.WebRequest]::GetSystemWebProxy().GetProxy($target)",
    "if ($proxy -and $proxy -ne $target) { $proxy.AbsoluteUri }",
  ].join('; ')
  try {
    const { stdout } = await execFileAsync(powershell, ['-NoProfile', '-NonInteractive', '-Command', readProxy],
      { timeout: 5000, windowsHide: true })
    const proxy = new URL(stdout.trim())
    if (['http:', 'https:', 'socks5:', 'socks5h:'].includes(proxy.protocol)) {
      return { ...process.env, HTTPS_PROXY: proxy.href }
    }
  } catch {
    // A direct system route has no proxy URL.
  }
  return process.env
}

function getJob(id) {
  const job = jobs.get(id)
  if (!job) throw new Error('Unknown job_id. Use an ID from this Codex session.')
  return job
}

function snapshot(job) {
  return {
    job_id: job.id,
    cwd: job.cwd,
    mode: job.mode,
    status: job.status,
    ...(job.result ?? {}),
  }
}

function contains(parent, child) {
  const difference = relative(parent, child)
  return difference === '' || (!isAbsolute(difference) && difference !== '..' && !difference.startsWith('..' + sep))
}

function stop(job, status, error) {
  if (job.status !== 'running') return
  job.status = 'stopping'
  job.requestedStop = { status, error }
  const child = job.child
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  if (windows) {
    const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')
    execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 },
      error => { if (error) child.kill() })
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      child.kill('SIGKILL')
    }
  }
}

async function delegate(args) {
  const { prompt, cwd, mode = 'review', follow_up_to, timeout_seconds = 900 } = args
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 50000) {
    throw new Error('Provide a non-empty prompt of at most 50,000 characters.')
  }
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw new Error('Provide an absolute local workspace path in cwd.')
  if (!['review', 'edit'].includes(mode)) throw new Error('mode must be review or edit.')
  if (!Number.isInteger(timeout_seconds) || timeout_seconds < 10 || timeout_seconds > 3600) {
    throw new Error('timeout_seconds must be between 10 and 3600.')
  }
  const directory = await realpath(cwd)
  if (!(await stat(directory)).isDirectory()) throw new Error('cwd must be a directory.')
  const env = await cliEnvironment()
  if (closing) throw new Error('The MCP session is closing.')
  const prior = follow_up_to === undefined ? null : getJob(follow_up_to)
  const conversationId = prior?.result?.conversation_id
  if (prior && (prior.status !== 'succeeded' || !conversationId || relative(prior.cwd, directory) !== '')) {
    throw new Error('Follow-up requires a successful job with an Antigravity conversation in the same directory.')
  }
  const active = [...jobs.values()].filter(job => job.status === 'running' || job.status === 'stopping')
  if (active.length >= 4) throw new Error('Four Antigravity jobs are active. Wait for one to finish.')
  if (active.some(job =>
    (conversationId && conversationId === job.resumedConversation) ||
    ((mode === 'edit' || job.mode === 'edit') && (contains(job.cwd, directory) || contains(directory, job.cwd))))) {
    throw new Error('An active job overlaps this conversation or editing workspace. Wait for it to finish.')
  }
  if (jobs.size >= 64) {
    const oldest = [...jobs.values()].find(job => !active.includes(job))
    jobs.delete(oldest.id)
  }

  const flags = [
    '--input-format', 'stream-json', '--output-format', 'stream-json', '--sandbox',
    mode === 'edit' ? '--mode=accept-edits' : '--mode=plan',
    '--print-timeout', `${timeout_seconds}s`,
  ]
  if (conversationId) flags.push('--conversation', conversationId)
  const executable = findCli()
  const child = spawn(executable, flags, {
    cwd: directory, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: !windows,
  })
  const job = {
    id: randomUUID(), cwd: directory, mode, child, resumedConversation: conversationId, status: 'running',
  }
  jobs.set(job.id, job)
  let terminal
  let spawnError
  let diagnostics = ''
  let authRequired = false
  let outputBytes = 0

  const watchdog = setTimeout(() => stop(job, 'timed_out', `Antigravity exceeded ${timeout_seconds} seconds.`),
    timeout_seconds * 1000 + 2000)

  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => {
    if (authRequired) return
    diagnostics = (diagnostics + chunk).slice(-6000)
    if (/authentication required/i.test(diagnostics)) {
      authRequired = true
      diagnostics = ''
      stop(job, 'failed', 'Antigravity CLI requires Google sign-in. Run agy interactively, sign in, then retry.')
    }
  })
  child.stdout.on('data', chunk => {
    outputBytes += chunk.length
    if (outputBytes > 32 * 1024 * 1024) stop(job, 'failed', 'Antigravity exceeded the output limit.')
  })
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity })
  output.on('line', line => {
    try {
      const message = JSON.parse(line)
      if (message.event === 'result') terminal = message.result
    } catch {
      // Only the CLI's final structured event is returned to Codex.
    }
  })
  child.once('error', error => { spawnError = error.message })
  child.stdin.on('error', () => {}) // CLI startup and authentication errors arrive on stderr.
  job.done = new Promise(resolve => {
    child.once('close', code => {
      clearTimeout(watchdog)
      const succeeded = code === 0 && terminal?.status === 'SUCCESS' && typeof terminal.response === 'string'
      job.status = job.requestedStop?.status ?? (succeeded ? 'succeeded' : 'failed')
      job.result = {
        exit_code: code,
        ...(typeof terminal?.conversation_id === 'string' && terminal.conversation_id && { conversation_id: terminal.conversation_id }),
        ...(typeof terminal?.status === 'string' && { agy_status: terminal.status }),
        ...(typeof terminal?.response === 'string' && {
          response: terminal.response.slice(0, 30000),
          response_truncated: terminal.response.length > 30000,
        }),
        ...(diagnostics.trim() && { diagnostics: diagnostics.trim() }),
      }
      if (job.status !== 'succeeded') {
        job.result.error = String(job.requestedStop?.error || spawnError || terminal?.error ||
          (diagnostics.trim() ? 'Antigravity reported a problem. See diagnostics.' :
            `Antigravity ended without a successful response (exit ${code ?? 'unknown'}).`)).slice(0, 6000)
      }
      resolve()
    })
  })
  const instruction = mode === 'review'
    ? 'Review and report findings. Do not modify files.\n\n'
    : 'Implement only the requested task in the assigned workspace. Report changed files and checks.\n\n'
  child.stdin.end(JSON.stringify({ event: 'user', message: { content: instruction + prompt } }) + '\n')
  return snapshot(job)
}

async function callTool(name, args, signal) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Expected tool arguments as an object.')
  if (name === 'delegate') return delegate(args)
  const job = getJob(args.job_id)
  if (name === 'cancel') {
    stop(job, 'cancelled', 'Antigravity job cancelled.')
  } else {
    const seconds = args.wait_seconds ?? 25
    if (!Number.isInteger(seconds) || seconds < 0 || seconds > 25) throw new Error('wait_seconds must be between 0 and 25.')
    if (seconds && (job.status === 'running' || job.status === 'stopping')) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, seconds * 1000)
        const ready = () => { clearTimeout(timer); resolve() }
        job.done.then(ready)
        signal.addEventListener('abort', ready, { once: true })
      })
    }
  }
  return snapshot(job)
}

function reply(id, result, error) {
  if (!closing) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result, error }) + '\n')
}

async function handle(line) {
  let request
  try {
    request = JSON.parse(line)
  } catch {
    return reply(null, undefined, { code: -32700, message: 'Invalid JSON' })
  }
  if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') {
    return reply(request?.id ?? null, undefined, { code: -32600, message: 'Invalid request' })
  }
  const { id, method, params } = request
  if (method === 'notifications/cancelled') {
    waiting.get(params?.requestId)?.abort()
    return
  }
  if (id === undefined) return
  if (method === 'initialize') {
    return reply(id, {
      protocolVersion: protocolVersions.includes(params?.protocolVersion) ? params.protocolVersion : protocolVersions[0],
      capabilities: { tools: {} },
      serverInfo: { name: 'antigravity', version: '1.0.2' },
      instructions: 'Use these tools when the user asks to delegate to Google Antigravity. Default to review. Use edit only with user authorization. Wait for a terminal status and verify changes independently.',
    })
  }
  if (method === 'ping') return reply(id, {})
  if (method === 'tools/list') return reply(id, { tools })
  if (method !== 'tools/call') return reply(id, undefined, { code: -32601, message: 'Method not found' })
  if (!tools.some(tool => tool.name === params?.name)) {
    return reply(id, undefined, { code: -32602, message: 'Unknown tool name' })
  }
  const controller = new AbortController()
  waiting.set(id, controller)
  try {
    const result = await callTool(params.name, params.arguments ?? {}, controller.signal)
    if (!controller.signal.aborted) {
      reply(id, { content: [{ type: 'text', text: JSON.stringify(result) }] })
    }
  } catch (error) {
    if (!controller.signal.aborted) reply(id, { isError: true, content: [{ type: 'text', text: error.message }] })
  } finally {
    waiting.delete(id)
  }
}

function shutdown() {
  closing = true
  for (const controller of waiting.values()) controller.abort()
  for (const job of jobs.values()) stop(job, 'cancelled', 'Codex session closed.')
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
input.on('line', handle)
input.once('close', shutdown)
process.once('SIGINT', () => input.close())
process.once('SIGTERM', () => input.close())
process.stdout.on('error', () => input.close())
