/** Real Cordis composition and fake local provider contracts for per-Worker subprocess execution. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { Context, Service } from '@deepseek-ai/cordis'
import { createScope, scopeTarget } from '@deepseek-ai/dsh-scope'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SubprocessHandle, SubprocessRuntime, SubprocessSpawnSpec, SubprocessTerminalSpawnSpec, SubprocessTerminalHandle } from '@deepseek-ai/dsh-subprocess'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { ToolsService, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry, NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as plugin from '../src/infra/worker-environment.ts'
import { bindWorkerEnvironment, workerEnvironmentScope, workerTicketId } from '../src/infra/worker-environment.ts'
import { DshExecutor, type ExecutorHost } from '../src/executor/dsh.ts'
import { Sessions, type SessionsHost } from '../src/app/sessions.ts'
import { KV } from '../src/kv.ts'
import type { Ticket } from '../src/core/index.ts'
import { SettingsSchema } from '../src/policy.ts'
import type { Health } from '../src/sources/host.ts'
import { deferred, waitUntil } from './fixtures/async.ts'

const disposers: (() => unknown | Promise<unknown>)[] = []
afterEach(async () => { for (const dispose of disposers.splice(0).reverse()) await dispose(); vi.unstubAllEnvs() })
const request = (env?: Record<string, string | undefined>): SubprocessSpawnSpec => ({ argv: ['sh', '-c', 'probe'], cwd: '/workspace',
  graceMs: 1000, stdio: { stdin: 'ignore', stdout: { maxBytes: 100 }, stderr: { maxBytes: 100 } }, ...env ? { env } : {} })
const output = (text = '', exitCode = 0): SubprocessHandle => ({ stdin: undefined, stdout: undefined, stderr: undefined, control: undefined,
  collected: { stdout: { readFrom: () => ({ text, nextOffset: text.length, lossy: false }) } },
  done: Promise.resolve({ exitCode, signal: null }), terminate: vi.fn(), waitForExit: async () => true })

/** A consumer shared by several preset Agents: like the shipped Bash plugin, its closure retains this context. */
class SharedShell extends Service {
  constructor(ctx: Context) { super(ctx, 'sharedShell') }
  execute(spec: SubprocessSpawnSpec) { return this.ctx.subprocess.spawn(spec) }
}
async function mounted() {
  const ctx = new Context(), nativeCtx = ctx.isolate('subprocess'), initiator = new AsyncLocalStorage<Agent>()
  const live = new Map<SessionId, Agent>()
  ctx.provide('agents', { currentInitiator: () => initiator.getStore(), get: (id: SessionId) => live.get(id) } as never)
  const native = { spawn: vi.fn((_spec: SubprocessSpawnSpec) => output()),
    resolveExecutable: vi.fn(async (command: string, _env?: Readonly<Record<string, string>>) => command),
    terminalEnvironment: vi.fn(async () => ({ platform: 'posix' as const, defaultShell: '/bin/sh' })),
    spawnTerminal: vi.fn(async (_spec: SubprocessTerminalSpawnSpec) => ({ marker: 'terminal', done: Promise.resolve({ exitCode: 0, signal: null }),
      terminate: vi.fn(async () => {}) }) as unknown as SubprocessTerminalHandle) }
  nativeCtx.provide('subprocess', native as unknown as SubprocessRuntime)
  await nativeCtx.plugin(plugin, { mode: 'capture' })
  const overlay = await ctx.plugin(plugin, { mode: 'overlay' })
  await waitUntil(() => !!ctx.get('workerEnvironmentScope') && !!ctx.get('subprocess'))
  new SharedShell(ctx)
  const shell = ctx.get('sharedShell') as SharedShell
  // This closure was registered once, before any of the agents below existed.
  const presetTool = (spec = request()) => shell.execute(spec)
  const agent = (id: string, parentSession?: string) => {
    const value = { id: id as SessionId, session: { header: { parentSession: parentSession as SessionId | undefined }, snapshotEvents: () => [] } } as unknown as Agent
    const scoped = createScope(ctx, value)
    Object.assign(value, { ctx: scoped.ctx })
    live.set(value.id, value)
    disposers.push(async () => { live.delete(value.id); await scoped.dispose() })
    return value
  }
  disposers.push(() => ctx.fiber.dispose())
  return { ctx, nativeCtx, native, initiator, agent, live, presetTool, overlay }
}
const toolCall = <T>(ctx: Context, agent: Agent, next: () => Promise<T>) =>
  ctx.waterfall(scopeTarget({}, agent) as never, 'tools/execute', { agent } as never, next as never) as Promise<T>

describe('Host subprocess decorator', () => {
  it('reaches a shared preset consumer and isolates overlapping calls and their asynchronous descendants', async () => {
    const h = await mounted(), a = h.agent('worker-a'), b = h.agent('worker-b')
    const originalPath = process.env.PATH, gate = deferred(), afterReturn = deferred()
    await bindWorkerEnvironment(h.ctx, a, async () => ({ prepare: '', env: { PROFILE: 'a', PATH: '/a/bin', GIT_DIR: undefined } }))
    await bindWorkerEnvironment(h.ctx, b, async () => ({ prepare: '', env: { PROFILE: 'b', PATH: '/b/bin', GIT_DIR: undefined } }))
    let background!: Promise<void>
    const first = toolCall(h.ctx, a, async () => {
      await gate.promise
      h.presetTool(request({ DSH_SESSION_ID: a.id }))
      background = afterReturn.promise.then(() => { h.presetTool() })
      return 'a'
    })
    const second = toolCall(h.ctx, b, async () => {
      h.presetTool(request({ DSH_SESSION_ID: b.id }))
      gate.resolve()
      return 'b'
    })
    expect(await Promise.all([first, second])).toEqual(['a', 'b'])
    afterReturn.resolve(); await background
    expect(h.native.spawn.mock.calls.map(([spec]) => spec.env?.PROFILE)).toEqual(['b', 'a', 'a'])
    expect(h.native.spawn.mock.calls[0]![0].env).toMatchObject({ PATH: '/b/bin', DSH_SESSION_ID: 'worker-b' })
    expect(h.native.spawn.mock.calls[1]![0].env).toHaveProperty('GIT_DIR', undefined)
    expect(process.env.PATH).toBe(originalPath)
    const unrelated = request({ EXTRA: 'untouched' }); h.presetTool(unrelated)
    expect(h.native.spawn.mock.calls.at(-1)![0]).toBe(unrelated)
  })

  it('keeps nested child calls in their owning Ticket and binds a restored Agent before its first call', async () => {
    const h = await mounted(), parent = h.agent('worker-ticket'), child = h.agent('child', parent.id), nested = h.agent('nested', child.id)
    for (const member of [parent, child, nested]) {
      expect(await workerTicketId(h.ctx, member)).toBe('ticket')
      await bindWorkerEnvironment(h.ctx, member, async () => ({ prepare: '', env: { PROFILE: 'ticket' } }))
    }
    await toolCall(h.ctx, child, async () => { h.presetTool(); return undefined })
    await toolCall(h.ctx, nested, async () => { h.presetTool(); return undefined })
    const restored = h.agent('worker-ticket')
    await bindWorkerEnvironment(h.ctx, restored, async () => ({ prepare: '', env: { PROFILE: 'ticket' } }))
    await toolCall(h.ctx, restored, async () => { h.presetTool(); return undefined })
    expect(h.native.spawn.mock.calls.map(([spec]) => spec.env?.PROFILE)).toEqual(['ticket', 'ticket', 'ticket'])
  })

  it('uses the serial Sessions creation hook for a Web UI resume and a cold nested descendant', async () => {
    const h = await mounted(), ticket = { id: 'ticket' } as Ticket
    h.ctx.provide('tools', { get: () => undefined, restrict: () => () => {}, guard: () => () => {} } as never)
    h.ctx.provide('systemPrompt', { section: () => () => {} } as never)
    h.ctx.provide('skills', { register: () => () => {} } as never)
    h.ctx.provide('sessionPersistence', { stat: async (id: string) => id === 'cold-child' ? { header: { parentSession: 'worker-ticket' } } : undefined } as never)
    const release = deferred(), environment = vi.fn(async () => { await release.promise; return { prepare: '', env: { PROFILE: 'restored' } } })
    const sessions = new Sessions({ context: h.ctx, masterId: 'router', lifetime: new AbortController().signal, closing: () => false,
      store: { tickets: { get: (id: string) => id === 'ticket' ? ticket : undefined }, get: () => undefined, keys: () => [] },
      health: { set: () => {} }, effects: { handle: () => {} }, tools: () => [], environment: () => [], workerEnvironment: environment,
      prompts: { current: () => ({ revision: 1, config: {} }), skills: () => new Map() } } as unknown as SessionsHost)
    sessions.install(); disposers.push(() => sessions.dispose())
    const restored = h.agent('worker-ticket')
    let announced = false
    const ready = h.ctx.serial(scopeTarget(restored, restored), 'agent/created', { agent: restored, source: 'resume' }).then(() => { announced = true })
    await waitUntil(() => environment.mock.calls.length === 1)
    expect(announced).toBe(false)
    release.resolve(); await ready
    await toolCall(h.ctx, restored, async () => { h.presetTool(); return undefined })
    const child = h.agent('resumed-nested', 'cold-child')
    await h.ctx.serial(scopeTarget(child, child), 'agent/created', { agent: child, source: 'resume' })
    await toolCall(h.ctx, child, async () => { h.presetTool(); return undefined })
    expect(h.native.spawn.mock.calls.map(([spec]) => spec.env?.PROFILE)).toEqual(['restored', 'restored'])
  })

  it('refuses dispatch when a Ticket ends during environment resolution but still opens its historical Session', async () => {
    const h = await mounted(), ticket = { id: 'ticket' } as Ticket
    h.ctx.provide('tools', { get: () => undefined, restrict: () => () => {}, guard: () => () => {} } as never)
    h.ctx.provide('systemPrompt', { section: () => () => {} } as never)
    h.ctx.provide('skills', { register: () => () => {} } as never)
    const environment = vi.fn(async () => ({ prepare: '', env: { PROFILE: 'ticket' } }))
    const sessions = new Sessions({ context: h.ctx, masterId: 'router', lifetime: new AbortController().signal, closing: () => false,
      store: { tickets: { get: () => ticket }, get: () => undefined, keys: () => [] }, health: { set: () => {} }, effects: { handle: () => {} },
      tools: () => [], environment: () => [], workerEnvironment: environment,
      prompts: { current: () => ({ revision: 1, config: {} }), skills: () => new Map() } } as unknown as SessionsHost)
    sessions.install(); disposers.push(() => sessions.dispose())
    const agent = h.agent('worker-ticket')
    await h.ctx.serial(scopeTarget(agent, agent), 'agent/created', { agent, source: 'resume' })
    const pending = deferred()
    environment.mockImplementationOnce(async () => { await pending.promise; return { prepare: '', env: { PROFILE: 'ticket' } } })
    const dispatch = toolCall(h.ctx, agent, async () => { h.presetTool(); return undefined })
    await waitUntil(() => environment.mock.calls.length === 2)
    ticket.ended = { at: 'now', by: 'human', outcome: 'stopped' }
    pending.resolve()
    await expect(dispatch).rejects.toMatchObject({ code: 'ticketEnded' })
    expect(h.native.spawn).not.toHaveBeenCalled()
    // Opening an ended Session decorates its read-only historical view; liveness authorization is only for tool dispatch.
    const historical = h.agent('worker-ticket')
    await expect(h.ctx.serial(scopeTarget(historical, historical), 'agent/created', { agent: historical, source: 'resume' })).resolves.toBeUndefined()
    const before = environment.mock.calls.length
    await expect(toolCall(h.ctx, historical, async () => { h.presetTool(); return undefined })).rejects.toMatchObject({ code: 'ticketEnded' })
    expect(environment.mock.calls.length).toBe(before)
    expect(h.native.spawn).not.toHaveBeenCalled()
  })

  it('reconstructs nested lineage from cold headers without loading ancestor Agents', async () => {
    const h = await mounted(), nested = h.agent('nested', 'cold-child')
    const stat = vi.fn(async (id: string) => id === 'cold-child' ? { header: { parentSession: 'worker-ticket' } } : undefined)
    h.ctx.provide('sessionPersistence', { stat } as never)
    expect(await workerTicketId(h.ctx, nested)).toBe('ticket')
    expect(h.live.size).toBe(1)
    expect(stat).toHaveBeenCalledWith('cold-child')
  })

  it('refuses new tools once resolution is disabled and removes the per-agent listener on teardown', async () => {
    const h = await mounted(), agent = h.agent('worker-ticket')
    let enabled = true
    const release = await bindWorkerEnvironment(h.ctx, agent, async () => {
      if (!enabled) throw new Error('environment disabled')
      return { prepare: '', env: { PROFILE: 'ticket' } }
    })
    enabled = false
    await expect(toolCall(h.ctx, agent, async () => { h.presetTool(); return undefined })).rejects.toThrow('environment disabled')
    expect(h.native.spawn).not.toHaveBeenCalled()
    release()
    expect(() => h.initiator.run(agent, h.presetTool)).toThrow('environment was released')
  })

  it('keeps native handles and lookup/signal options intact and refuses unsupported terminal removals', async () => {
    const h = await mounted(), scope = workerEnvironmentScope(h.ctx), signal = new AbortController().signal
    const handle = output(); h.native.spawn.mockReturnValue(handle)
    expect(scope.run({ PATH: '/worker/bin' }, () => h.ctx.subprocess.spawn(request()))).toBe(handle)
    await scope.run({ PATH: '/worker/bin' }, () => h.ctx.subprocess.resolveExecutable('gh', { EXTRA: 'keep' }, signal))
    expect(h.native.resolveExecutable).toHaveBeenLastCalledWith('gh', { PATH: '/worker/bin', EXTRA: 'keep' }, signal)
    const terminal: SubprocessTerminalSpawnSpec = { argv: ['sh'], cwd: '/workspace', rows: 24, cols: 80, terminalType: 'xterm', graceMs: 1000 }
    await h.ctx.subprocess.spawnTerminal(terminal)
    expect(h.native.spawnTerminal).toHaveBeenLastCalledWith({ ...terminal, signal: expect.any(AbortSignal) })
    vi.stubEnv('GIT_DIR', '/ambient')
    await expect(scope.run({ GIT_DIR: undefined }, () => h.ctx.subprocess.spawnTerminal(terminal))).rejects.toThrow('cannot remove ambient variables')
    expect(h.native.spawnTerminal).toHaveBeenCalledTimes(1)
  })

  it('revokes detached future spawns on unbind while leaving already-started handles to their owner', async () => {
    const h = await mounted(), agent = h.agent('worker-ticket'), later = deferred()
    const release = await bindWorkerEnvironment(h.ctx, agent, async () => ({ prepare: '', env: { PROFILE: 'ticket' } }))
    let background!: Promise<SubprocessHandle>
    await toolCall(h.ctx, agent, async () => { background = later.promise.then(() => h.presetTool()); return undefined })
    release(); later.resolve()
    await expect(background).rejects.toThrow('environment was released')
    expect(h.native.spawn).not.toHaveBeenCalled()
  })

  it('joins unfinished native ranges on provider disposal without touching direct native calls', async () => {
    const h = await mounted(), exited = deferred(), provider = h.ctx.subprocess, scope = workerEnvironmentScope(h.ctx)
    const direct = output()
    const managed = { ...output(), terminate: vi.fn(() => exited.resolve()), waitForExit: vi.fn(async () => { await exited.promise; return true }) }
    h.native.spawn.mockReturnValueOnce(direct).mockReturnValueOnce(managed)
    h.nativeCtx.subprocess.spawn(request())
    expect(h.presetTool()).toBe(managed)
    // Direct command done already resolved, but its managed range is still running.
    await Promise.resolve()
    await h.overlay.dispose()
    expect(managed.terminate).toHaveBeenCalledTimes(1)
    expect(direct.terminate).not.toHaveBeenCalled()
    expect(managed.waitForExit).toHaveBeenCalled()
    expect(() => provider.spawn(request())).toThrow('provider is stopping')
    expect(() => scope.run({ PROFILE: 'late' }, () => {})).toThrow('provider is stopping')
  })

  it('delegates terminal output and memoizes cleanup, including pending allocations during disposal', async () => {
    const h = await mounted(), terminate = vi.fn(async () => {}), terminal = { done: Promise.resolve({ exitCode: 0, signal: null }),
      output: { marker: 'output' }, terminate, write: vi.fn(async () => {}) } as unknown as SubprocessTerminalHandle
    h.native.spawnTerminal.mockResolvedValueOnce(terminal)
    const spec: SubprocessTerminalSpawnSpec = { argv: ['sh'], cwd: '/workspace', rows: 24, cols: 80, terminalType: 'xterm', graceMs: 1000 }
    const managed = await h.ctx.subprocess.spawnTerminal(spec)
    expect(managed.output).toBe(terminal.output)
    expect(managed.done).toBe(terminal.done)
    await Promise.all([managed.terminate(), managed.terminate()])
    expect(terminate).toHaveBeenCalledTimes(1)
    h.native.spawnTerminal.mockImplementationOnce(({ signal }) => new Promise((_resolve, reject) => {
      signal!.addEventListener('abort', () => reject(new Error('allocation aborted')), { once: true })
    }))
    const pending = h.ctx.subprocess.spawnTerminal(spec)
    const rejected = expect(pending).rejects.toThrow('allocation aborted')
    await h.overlay.dispose(); await rejected
    expect(terminate).toHaveBeenCalledTimes(1)
    expect(h.native.spawnTerminal.mock.calls.at(-1)![0].signal?.aborted).toBe(true)
  })

  it('fails closed if the bundle provider is absent', async () => {
    const ctx = new Context()
    expect(() => workerEnvironmentScope(ctx)).toThrow('scoped subprocess provider is not installed')
    await ctx.fiber.dispose()
  })
})

async function executorFixture() {
  const h = await mounted(), directory = mkdtempSync(join(tmpdir(), 'scoped-prepare-'))
  disposers.push(() => rmSync(directory, { recursive: true, force: true }))
  const workspace = join(directory, 'ticket'), records = new Map<string, unknown>()
  const ticket: Ticket = { id: 'ticket', title: 'Work', decisionId: 'decision', channels: [], createdAt: 'now', updatedAt: 'now',
    origin: { triggerId: 'missing', triggerIds: [] }, assignments: [{ id: 'assignment', state: 'pending', createdAt: 'now' }],
    inputs: [], undelivered: [], mandate: { strength: 'explicit', basis: { via: 'listed' }, policyVersion: 'v1', actor: { source: 'github', id: 'alice' }, scope: 'work' },
    execution: { name: 'ticket', directory: workspace, assignment: '',
      environment: { id: 'a', revision: 'revision-a', sources: {}, sourceId: 'github', selectedBy: 'fixed', routingRevision: 'route' } } }
  const handlers = new Map<string, (payload: { ticketId: string; assignmentId: string }) => Promise<void>>()
  const workerEnvironment = vi.fn(async () => ({ prepare: 'prepare-a', env: { PROFILE: 'a', DSH_SUPERAGENT_DIR: workspace } }))
  const ensure = vi.fn(async () => ({ inbox: { remove: () => {} } })), prompt = vi.fn(async () => {})
  const report = vi.fn((_id: string, value: { state: string; summary: string }) => {
    ticket.assignments[0]!.report = { ...value, at: 'now' } as never
    return ticket
  })
  const host = { context: h.ctx, machine: { stateDir: directory }, lifetime: new AbortController().signal, closing: () => false, paused: () => false,
    store: { tickets: { get: () => ticket, open: () => [ticket] }, triggers: { get: () => undefined }, settings: () => SettingsSchema.parse({}),
      get: (key: string) => records.get(key), set: (key: string, value: unknown) => records.set(key, value),
      delete: (key: string) => { records.delete(key) }, atomic: (run: () => unknown) => run() },
    effects: { handle: (kind: string, run: (payload: { ticketId: string; assignmentId: string }) => Promise<void>) => handlers.set(kind, run) },
    sessions: { ensure, prompt, holds: async () => false, relay: vi.fn() }, workerEnvironment, bindExecution: () => ticket.execution,
    engine: { report, assignmentStarted: vi.fn() }, sourceLink: async () => ({}), repliedTo: () => undefined,
  } as unknown as ExecutorHost
  new DshExecutor(host)
  return { ...h, directory, workspace, records, ticket, workerEnvironment, ensure, prompt, report,
    launch: () => handlers.get('launch')!({ ticketId: ticket.id, assignmentId: ticket.assignments[0]!.id }) }
}

describe('preparation readiness', () => {
  it('does not adopt a partial directory and retries the pinned command before recording readiness', async () => {
    const h = await executorFixture()
    mkdirSync(h.workspace); writeFileSync(join(h.workspace, 'partial'), 'preserved')
    let failed = true
    h.native.spawn.mockImplementation(spec => spec.argv[0] === 'sh' ? output('', failed ? 1 : 0) : output())
    await h.launch()
    expect(h.report).toHaveBeenCalledWith('ticket', expect.objectContaining({ state: 'failed' }))
    expect(h.ensure).not.toHaveBeenCalled()
    expect(h.records.get(KV.execution.prepared('ticket'))).toBeUndefined()
    expect(readFileSync(join(h.workspace, 'partial'), 'utf8')).toBe('preserved')
    failed = false
    await h.launch()
    expect(h.native.spawn.mock.calls.filter(([spec]) => spec.argv[0] === 'sh').map(([spec]) => spec.argv[2])).toEqual(['prepare-a', 'prepare-a'])
    expect(h.records.get(KV.execution.prepared('ticket'))).toEqual({ revision: 'revision-a', directory: h.workspace, canonical: realpathSync(h.workspace) })
    expect(h.ensure).toHaveBeenCalledTimes(1)
    await h.launch()
    expect(h.native.spawn.mock.calls.filter(([spec]) => spec.argv[0] === 'sh')).toHaveLength(2)
    expect(h.native.spawn.mock.calls.every(([spec]) => spec.env?.PROFILE === 'a')).toBe(true)
  })

  it('retries after a missing prepared directory is recreated by a failed prepare', async () => {
    const h = await executorFixture()
    // A previous successful preparation left a marker, but its directory has since gone missing.
    h.records.set(KV.execution.prepared('ticket'), { revision: 'revision-a', directory: h.workspace })
    let prepareCalls = 0, succeeds = false
    h.native.spawn.mockImplementation(spec => {
      if (spec.argv[0] !== 'sh') return output()
      if (++prepareCalls === 1) {
        mkdirSync(h.workspace)
        writeFileSync(join(h.workspace, 'partial'), 'preserved')
      }
      return output('', succeeds ? 0 : 1)
    })

    await h.launch()
    expect(h.report).toHaveBeenCalledWith('ticket', expect.objectContaining({ state: 'failed' }))
    expect(h.ensure).not.toHaveBeenCalled()
    expect(readFileSync(join(h.workspace, 'partial'), 'utf8')).toBe('preserved')

    // A retry must execute prepare again, not adopt the partial directory using the old marker.
    await h.launch()
    expect(prepareCalls).toBe(2)
    expect(h.ensure).not.toHaveBeenCalled()
    expect(readFileSync(join(h.workspace, 'partial'), 'utf8')).toBe('preserved')

    succeeds = true
    await h.launch()
    expect(prepareCalls).toBe(3)
    expect(h.ensure).toHaveBeenCalledTimes(1)
    expect(h.records.get(KV.execution.prepared('ticket'))).toEqual({ revision: 'revision-a', directory: h.workspace, canonical: realpathSync(h.workspace) })
    expect(readFileSync(join(h.workspace, 'partial'), 'utf8')).toBe('preserved')
  })

  it.each([
    { name: 'a different revision', marker: (directory: string) => ({ revision: 'older', directory }), directoryExists: true },
    { name: 'a different directory', marker: (_directory: string) => ({ revision: 'revision-a', directory: '/other/workspace' }), directoryExists: true },
    { name: 'a legacy marker for a missing directory', marker: (directory: string) => ({ revision: 'revision-a', directory, legacy: true }), directoryExists: false },
  ])('invalidates $name before a failed re-preparation', async ({ marker, directoryExists }) => {
    const h = await executorFixture()
    if (directoryExists) mkdirSync(h.workspace)
    h.records.set(KV.execution.prepared('ticket'), marker(h.workspace))
    let markerAtPrepare: unknown = 'not started'
    h.native.spawn.mockImplementation(spec => {
      if (spec.argv[0] !== 'sh') return output()
      markerAtPrepare = h.records.get(KV.execution.prepared('ticket'))
      mkdirSync(h.workspace, { recursive: true })
      writeFileSync(join(h.workspace, 'partial'), 'preserved')
      return output('', 1)
    })

    await h.launch()
    expect(markerAtPrepare).toBeUndefined()
    expect(h.report).toHaveBeenCalledWith('ticket', expect.objectContaining({ state: 'failed' }))
    expect(h.ensure).not.toHaveBeenCalled()
    expect(h.records.get(KV.execution.prepared('ticket'))).toBeUndefined()
    expect(readFileSync(join(h.workspace, 'partial'), 'utf8')).toBe('preserved')
  })

  it('does not retain an old marker when empty preparation fails directory checks', async () => {
    const h = await executorFixture()
    h.records.set(KV.execution.prepared('ticket'), { revision: 'revision-a', directory: h.workspace })
    h.workerEnvironment.mockResolvedValue({ prepare: '', env: { PROFILE: 'a', DSH_SUPERAGENT_DIR: h.workspace } })
    let verifyFails = true
    h.native.spawn.mockImplementation(spec => spec.argv[0] === 'git' ? output('', verifyFails ? 2 : 0) : output())

    await h.launch()
    expect(h.report).toHaveBeenCalledWith('ticket', expect.objectContaining({ state: 'failed' }))
    expect(h.ensure).not.toHaveBeenCalled()
    expect(h.records.get(KV.execution.prepared('ticket'))).toBeUndefined()
    writeFileSync(join(h.workspace, 'partial'), 'preserved')

    verifyFails = false
    await h.launch()
    expect(h.native.spawn.mock.calls.filter(([spec]) => spec.argv[0] === 'sh')).toHaveLength(0)
    expect(h.ensure).toHaveBeenCalledTimes(1)
    expect(h.records.get(KV.execution.prepared('ticket'))).toEqual({ revision: 'revision-a', directory: h.workspace, canonical: realpathSync(h.workspace) })
    expect(readFileSync(join(h.workspace, 'partial'), 'utf8')).toBe('preserved')
  })

  it('accepts a matching legacy marker only while the directory exists and still verifies git configuration', async () => {
    const h = await executorFixture()
    mkdirSync(h.workspace)
    h.records.set(KV.execution.prepared('ticket'), { revision: 'revision-a', directory: h.workspace, legacy: true })
    await h.launch()
    expect(h.native.spawn.mock.calls.filter(([spec]) => spec.argv[0] === 'sh')).toHaveLength(0)
    expect(h.native.spawn.mock.calls.some(([spec]) => spec.argv[0] === 'git')).toBe(true)
    expect(h.records.get(KV.execution.prepared('ticket'))).toEqual({ revision: 'revision-a', directory: h.workspace, canonical: realpathSync(h.workspace) })
    rmSync(h.workspace, { recursive: true })
    await h.launch()
    expect(h.native.spawn.mock.calls.filter(([spec]) => spec.argv[0] === 'sh')).toHaveLength(1)
    expect(h.records.get(KV.execution.prepared('ticket'))).not.toHaveProperty('legacy')
  })

  it('checks availability before using an existing readiness marker', async () => {
    const h = await executorFixture()
    mkdirSync(h.workspace)
    h.records.set(KV.execution.prepared('ticket'), { revision: 'revision-a', directory: h.workspace })
    h.workerEnvironment.mockRejectedValue(new Error('environment disabled'))
    await h.launch()
    expect(h.native.spawn).not.toHaveBeenCalled()
    expect(h.ensure).not.toHaveBeenCalled()
    expect(h.report).toHaveBeenCalledWith('ticket', expect.objectContaining({ state: 'failed', summary: expect.stringContaining('environment disabled') }))
  })

  it('admits DSH 0.3.0 worker tools including deferred document/team registries and Computer Use, while blocking Computer Use on Router and Watchdog', async () => {
    const h = await mounted(), ticket = { id: 'ticket' } as Ticket
    h.ctx.reflect.provide('sessionProjections', { register: () => () => {} })
    await h.ctx.plugin(SystemPrompt)
    await h.ctx.plugin(ToolsService)
    h.ctx.tools.setRoot(new NativeToolRegistry())
    h.ctx.provide('skills', { register: () => () => {} } as never)
    const tool = (name: string): ToolDefinition => ({ name, description: name, parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'object', additionalProperties: true }, render: () => [] }, execute: async () => ({ ok: true }) })
    // Global tools, including an AgentToolRegistry (like tool-agent-team) whose entries stay hidden until activated for an Agent.
    for (const name of ['read', 'write', 'edit', 'apply_patch', 'read_image', 'bash', 'job_output', 'job_list', 'job_kill',
      'web_search', 'web_fetch', 'skill', 'subagent', 'subagent_fork', 'cordis_inspect', 'enter_worktree', 'exit_worktree',
      'ask_user_question', 'present', 'schedule_create']) {
      h.ctx.tools.register(tool(name))
    }
    const teamTools = new AgentToolRegistry()
    for (const name of ['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update']) teamTools.register(tool(name))
    h.ctx.tools.include(teamTools)
    // Preset-scoped AgentToolRegistry (like tool-document, activated when the `office` skill loads).
    let scopedRoot!: Context
    await h.ctx.inject(['tools', 'systemPrompt', 'skills'], child => { scopedRoot = child })
    const presetKey = {}, presetScope = createScope(scopedRoot, presetKey)
    const documentTools = new AgentToolRegistry()
    for (const name of ['document_render', 'document_convert', 'document_recalculate']) documentTools.register(tool(name))
    presetScope.ctx.tools.include(documentTools)

    const sessions = new Sessions({ context: h.ctx, masterId: 'router', watchdogIds: () => ['watchdog-patrol'],
      lifetime: new AbortController().signal, closing: () => false,
      store: { tickets: { get: (id: string) => id === 'ticket' ? ticket : undefined }, get: () => undefined, keys: () => [] },
      health: { set: () => {} }, effects: { handle: () => {} }, tools: () => [], environment: () => [],
      workerEnvironment: async () => ({ prepare: '', env: {} }),
      prompts: { current: () => ({ revision: 1, config: { skills: {} } }), skills: () => new Map(), teamSkills: () => new Map() } } as unknown as SessionsHost)
    sessions.install(); disposers.push(() => sessions.dispose())

    const makeAgent = (id: string, parentCtx = scopedRoot, parent?: object): Agent => {
      const target = { id: id as SessionId, status: 'idle', session: { id: id as SessionId, header: {}, snapshotEvents: () => [] } } as unknown as Agent
      const scope = createScope(parentCtx, target, parent ? { parent } : undefined)
      Object.assign(target, { ctx: scope.ctx })
      h.live.set(id as SessionId, target)
      return target
    }
    const worker = makeAgent('worker-ticket', presetScope.ctx, presetKey)
    const router = makeAgent('router')
    const watchdog = makeAgent('watchdog-patrol')
    for (const agent of [worker, router, watchdog]) {
      await h.ctx.serial(scopeTarget(agent, agent), 'agent/created', { agent, source: 'resume' })
      // DSH 0.3.0's installCuaTools registers cua_run_code in each Agent's own scope (outside restrict).
      agent.ctx.tools.register(tool('cua_run_code'))
    }

    // Activate deferred document and team tools for the Worker after decoration (as office skill / Team mode do).
    documentTools.set(worker, ['document_render', 'document_convert', 'document_recalculate'])
    teamTools.set(worker, ['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update'])

    const visible = new Set(h.ctx.tools.getAll(worker).map(item => item.name))
    for (const expected of ['apply_patch', 'web_fetch', 'subagent_fork', 'cordis_inspect', 'enter_worktree', 'exit_worktree',
      'cua_run_code', 'document_render', 'document_convert', 'document_recalculate',
      'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update']) {
      expect(visible.has(expected), expected).toBe(true)
    }
    for (const blocked of ['ask_user_question', 'present', 'schedule_create']) expect(visible.has(blocked), blocked).toBe(false)

    // Computer Use is allowed for a live Worker, blocked for Router and Watchdog, and blocked for the Worker once its Ticket ends.
    const exec = (agent: Agent, name: string) => ({ name, arguments: {}, agent, callId: '1', signal: new AbortController().signal, definition: tool(name) }) as never
    expect(h.ctx.tools.checkGuards(exec(worker, 'cua_run_code'))).toBeUndefined()
    expect(h.ctx.tools.checkGuards(exec(router, 'cua_run_code'))?.reason).toContain('Worker Sessions')
    expect(h.ctx.tools.checkGuards(exec(router, 'cua'))?.reason).toContain('Worker Sessions')
    expect(h.ctx.tools.checkGuards(exec(watchdog, 'cua_run_code'))?.reason).toContain('Watchdog Sessions')
    expect(h.ctx.tools.checkGuards(exec(watchdog, 'cua'))?.reason).toContain('Watchdog Sessions')
    ticket.ended = { at: 'now', by: 'human', outcome: 'stopped' }
    expect(h.ctx.tools.checkGuards(exec(worker, 'cua_run_code'))?.reason).toContain('Ticket ended')
  })
})

/** An ended Ticket in an `alerts` environment whose scratch directory links into a shared knowledge base outside the root. */
async function retentionFixture(hours: number | null = 24) {
  const h = await mounted(), base = mkdtempSync(join(tmpdir(), 'scoped-retention-'))
  disposers.push(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'work'), kb = join(base, 'alerts-kb'), name = 'triage-0123456789ab', workspace = join(root, name)
  mkdirSync(join(kb, 'runbooks'), { recursive: true }); writeFileSync(join(kb, 'runbooks', 'redis.md'), 'keep me')
  mkdirSync(workspace, { recursive: true }); symlinkSync(kb, join(workspace, 'kb')); writeFileSync(join(workspace, 'report.md'), 'triage')
  const records = new Map<string, unknown>(), endedAt = '2026-12-01T00:00:00.000Z'
  const ticket: Ticket = { id: 'ticket', title: 'Triage', decisionId: 'decision', channels: [], createdAt: endedAt, updatedAt: endedAt,
    origin: { triggerId: 'missing', triggerIds: [] }, assignments: [{ id: 'assignment', state: 'ended', createdAt: endedAt }],
    inputs: [], undelivered: [], ended: { at: endedAt, by: 'executor', outcome: 'completed' },
    mandate: { strength: 'explicit', basis: { via: 'listed' }, policyVersion: 'v1', actor: { source: 'feishu', id: 'alice' }, scope: 'triage' },
    execution: { name, directory: workspace, assignment: '',
      environment: { id: 'alerts', revision: 'revision-a', sources: {}, sourceId: 'feishu', selectedBy: 'fixed', routingRevision: 'route' } } }
  records.set(KV.execution.snapshot('alerts', 'revision-a'), { id: 'alerts', revision: 'revision-a', directory: root, config: {} })
  records.set(KV.execution.prepared('ticket'), { revision: 'revision-a', directory: workspace, canonical: realpathSync(workspace) })
  const state = { settings: SettingsSchema.parse({ environments: { alerts: { title: 'Alerts', retentionHours: hours } } }), paused: false }
  let health: Health | undefined
  const workspaces = { get: () => health, set: (value: Health) => { health = value }, release: () => {} }
  const handlers = new Map<string, (payload: { ticketId: string; assignmentId: string }) => Promise<void>>()
  const workerEnvironment = vi.fn(async () => ({ prepare: 'prepare-a', env: { PROFILE: 'a' } }))
  const ensure = vi.fn(async () => ({ inbox: { remove: () => {} } })), prompt = vi.fn(async (..._args: unknown[]) => {})
  const keys = vi.fn((family: { prefix: string }) => [...records.keys()].filter(key => key.startsWith(family.prefix)))
  const host = { context: h.ctx, machine: { stateDir: base }, lifetime: new AbortController().signal, closing: () => false,
    paused: () => state.paused,
    store: { tickets: { get: (id: string) => id === ticket.id ? ticket : undefined, open: () => ticket.ended ? [] : [ticket] },
      triggers: { get: () => undefined }, settings: () => state.settings, keys,
      get: (key: string) => records.get(key), set: (key: string, value: unknown) => records.set(key, value),
      delete: (key: string) => { records.delete(key) }, atomic: (run: () => unknown) => run() },
    effects: { handle: (kind: string, run: (payload: { ticketId: string; assignmentId: string }) => Promise<void>) => handlers.set(kind, run) },
    sessions: { ensure, prompt, holds: async () => true, relay: vi.fn() }, workerEnvironment, bindExecution: () => ticket.execution,
    engine: { report: vi.fn(), assignmentStarted: vi.fn() }, sourceLink: async () => ({}), repliedTo: () => undefined, workspaces,
  } as unknown as ExecutorHost
  const executor = new DshExecutor(host)
  disposers.push(() => executor.dispose())
  const due = Date.parse(endedAt) + 25 * 3_600_000
  /** A person's message resumed the ticket: it is open again with a pending Assignment. */
  const resume = () => {
    delete ticket.ended
    ticket.assignments.push({ id: 'assignment-2', state: 'pending', createdAt: endedAt })
    return handlers.get('launch')!({ ticketId: ticket.id, assignmentId: 'assignment-2' })
  }
  const sh = () => h.native.spawn.mock.calls.filter(([spec]) => spec.argv[0] === 'sh')
  return { ...h, executor, ticket, records, state, root, kb, workspace, name, due, workspaces, workerEnvironment, ensure, prompt, keys, resume, sh }
}

describe('workspace retention', () => {
  it('removes a due ended Ticket directory without following links into a shared knowledge base, and records the removal', async () => {
    const h = await retentionFixture()
    await expect(h.executor.sweepWorkspaces(h.due)).resolves.toEqual(['ticket'])
    expect(existsSync(h.workspace)).toBe(false)
    expect(readFileSync(join(h.kb, 'runbooks', 'redis.md'), 'utf8')).toBe('keep me')
    expect(h.records.get(KV.execution.prepared('ticket'))).toBeUndefined()
    expect(h.records.get(KV.execution.removed('ticket'))).toEqual({ at: expect.any(String), directory: h.workspace, revision: 'revision-a' })
    expect(h.workerEnvironment).not.toHaveBeenCalled()
    // Nothing is left to remove on the next sweep.
    await expect(h.executor.sweepWorkspaces(h.due)).resolves.toEqual([])
  })

  it('reads no marker and touches no file while no environment sets retention', async () => {
    const h = await retentionFixture(null)
    await expect(h.executor.sweepWorkspaces(h.due + 1e12)).resolves.toEqual([])
    expect(h.keys).not.toHaveBeenCalled()
    expect(existsSync(h.workspace)).toBe(true)
    expect(h.records.get(KV.execution.prepared('ticket'))).toBeDefined()
  })

  it.each([
    { name: 'an open Ticket', change: (h: Awaited<ReturnType<typeof retentionFixture>>) => { delete h.ticket.ended } },
    { name: 'a Ticket not yet due', change: (h: Awaited<ReturnType<typeof retentionFixture>>) => { h.ticket.ended!.at = new Date(h.due - 3_600_000).toISOString() } },
    { name: 'a legacy marker', change: (h: Awaited<ReturnType<typeof retentionFixture>>) => {
      h.records.set(KV.execution.prepared('ticket'), { revision: 'revision-a', directory: h.workspace, legacy: true }) } },
    { name: 'paused processing', change: (h: Awaited<ReturnType<typeof retentionFixture>>) => { h.state.paused = true } },
    { name: 'a person\'s message waiting to resume it', change: (h: Awaited<ReturnType<typeof retentionFixture>>) => {
      h.ticket.inputs.push({ id: 'input', kind: 'trigger', triggerId: 'trigger', at: 'now', human: true }); h.ticket.undelivered.push('input') } },
    { name: 'a running turn in its Session', change: (h: Awaited<ReturnType<typeof retentionFixture>>) => {
      h.live.set('worker-ticket' as SessionId, { id: 'worker-ticket', status: 'running' } as unknown as Agent) } },
    { name: 'a running shell job of its Session', change: (h: Awaited<ReturnType<typeof retentionFixture>>) => {
      h.ctx.provide('jobs', { list: () => [{ id: 'job', owner: 'worker-ticket', status: 'running' }] } as never) } },
    { name: 'an environment that no longer exists', change: (h: Awaited<ReturnType<typeof retentionFixture>>) => {
      h.state.settings = SettingsSchema.parse({ environments: { other: { retentionHours: 1 } } }) } },
    { name: 'a marker for another directory', change: (h: Awaited<ReturnType<typeof retentionFixture>>) => {
      h.records.set(KV.execution.prepared('ticket'), { revision: 'revision-a', directory: join(h.root, 'other') }) } },
  ])('leaves the directory and marker of $name alone', async ({ change }) => {
    const h = await retentionFixture()
    change(h)
    await expect(h.executor.sweepWorkspaces(h.due)).resolves.toEqual([])
    expect(existsSync(join(h.workspace, 'report.md'))).toBe(true)
    expect(h.records.get(KV.execution.prepared('ticket'))).toBeDefined()
    expect(h.records.get(KV.execution.removed('ticket'))).toBeUndefined()
  })

  it('refuses a root swapped for a link since preparation, reporting it after repeated failures and recovering once it stops', async () => {
    const h = await retentionFixture()
    rmSync(h.root, { recursive: true }); mkdirSync(join(h.kb, h.name)); writeFileSync(join(h.kb, h.name, 'shared.md'), 'shared'); symlinkSync(h.kb, h.root)
    for (let attempt = 1; attempt <= 3; attempt++) {
      await expect(h.executor.sweepWorkspaces(h.due)).resolves.toEqual([])
      expect(h.workspaces.get()?.state, `attempt ${attempt}`).toBe(attempt < 3 ? undefined : 'error')
    }
    expect(h.workspaces.get()?.detail).toContain('ticket')
    expect(readFileSync(join(h.kb, h.name, 'shared.md'), 'utf8')).toBe('shared')
    expect(h.records.get(KV.execution.prepared('ticket'))).toBeDefined()
    h.state.settings = SettingsSchema.parse({ environments: { alerts: { title: 'Alerts', retentionHours: null } } })
    await h.executor.sweepWorkspaces(h.due)
    expect(h.workspaces.get()?.state).toBe('ready')
  })

  it('has git remove a linked worktree under the pinned environment, and waits while that environment refuses execution', async () => {
    const h = await retentionFixture()
    writeFileSync(join(h.workspace, '.git'), 'gitdir: /repository/.git/worktrees/triage\n')
    h.native.spawn.mockImplementation(spec => {
      if (spec.argv.join(' ') === 'git worktree remove --force .') rmSync(spec.cwd!, { recursive: true, force: true })
      return output()
    })
    h.workerEnvironment.mockRejectedValueOnce(new Error('environment disabled'))
    await expect(h.executor.sweepWorkspaces(h.due)).resolves.toEqual([])
    expect(existsSync(join(h.workspace, '.git'))).toBe(true)
    expect(h.records.get(KV.execution.prepared('ticket'))).toBeDefined()
    await expect(h.executor.sweepWorkspaces(h.due)).resolves.toEqual(['ticket'])
    const removal = h.native.spawn.mock.calls.find(([spec]) => spec.argv[0] === 'git')![0]
    expect([removal.argv, removal.cwd, removal.env?.PROFILE]).toEqual([['git', 'worktree', 'remove', '--force', '.'], h.workspace, 'a'])
    expect(existsSync(h.workspace)).toBe(false)
    expect(readFileSync(join(h.kb, 'runbooks', 'redis.md'), 'utf8')).toBe('keep me')
  })

  it('clears a marker whose directory is already gone, such as after a crash between removal and marker, without recording a removal', async () => {
    const h = await retentionFixture()
    rmSync(h.workspace, { recursive: true })
    await expect(h.executor.sweepWorkspaces(h.due)).resolves.toEqual(['ticket'])
    expect(h.records.get(KV.execution.prepared('ticket'))).toBeUndefined()
    expect(h.records.get(KV.execution.removed('ticket'))).toBeUndefined()
  })

  it('makes a resume wait for a running removal, then prepares the directory again and tells the worker', async () => {
    const h = await retentionFixture()
    writeFileSync(join(h.workspace, '.git'), 'gitdir: /repository/.git/worktrees/triage\n')
    const removing = deferred()
    h.native.spawn.mockImplementation(spec => {
      if (spec.argv.join(' ') !== 'git worktree remove --force .') return output()
      return { ...output(), done: removing.promise.then(() => { rmSync(spec.cwd!, { recursive: true, force: true }); return { exitCode: 0, signal: null } }) }
    })
    const sweep = h.executor.sweepWorkspaces(h.due)
    await waitUntil(() => h.native.spawn.mock.calls.some(([spec]) => spec.argv[0] === 'git'))
    const launch = h.resume()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(h.sh()).toHaveLength(0)
    removing.resolve()
    await expect(sweep).resolves.toEqual(['ticket'])
    await launch
    expect(h.sh().map(([spec]) => spec.argv[2])).toEqual(['prepare-a'])
    expect(h.records.get(KV.execution.prepared('ticket'))).toEqual({ revision: 'revision-a', directory: h.workspace, canonical: realpathSync(h.workspace) })
    expect(h.records.get(KV.execution.removed('ticket'))).toBeUndefined()
    const message = JSON.parse(String(h.prompt.mock.calls.at(-1)![2])) as Record<string, unknown>
    expect(message).toMatchObject({ ticket_id: 'ticket', assignment: 2, workspace_note: expect.stringContaining('retention') })
  })

  it('says nothing of a removal when a resumed directory was never removed', async () => {
    const h = await retentionFixture()
    await h.resume()
    expect(h.sh()).toHaveLength(0)
    const message = JSON.parse(String(h.prompt.mock.calls.at(-1)![2])) as Record<string, unknown>
    expect(message).not.toHaveProperty('workspace_note')
  })
})
