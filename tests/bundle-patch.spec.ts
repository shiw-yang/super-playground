/** The bundle's patch, read with the entry-list dialect DSH reads bundle patches with, and the agent preset it defines. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { applyEntryPatches, parseEntryYaml } from '@deepseek-ai/cordis-plugin-include'
import { expect, it } from 'vitest'
import { ROUTER_PRESET, WATCHDOG_PRESET, WORKER_PRESET } from '../src/app/sessions.ts'

interface Row { id?: string; name: string; disabled?: unknown; group?: boolean; isolate?: Record<string, string | boolean>; config?: Record<string, unknown> & { plugins?: Row[] } | Row[] }
/** The patch as DSH reads it: Cordis's include plugin parses `!!js` scalars, and applies the inserts to an entry list. */
function patched(): Row[] {
  const patches = parseEntryYaml(readFileSync(join(import.meta.dirname, '..', 'cordis.patch.yml'), 'utf8')) as Parameters<typeof applyEntryPatches>[1]
  const warnings: string[] = []
  // Base rows contributed by DSH's base and web-app (`cua.patch.yml`) before bundle patches apply.
  const base = [
    { id: 'subprocess', name: '@deepseek-ai/dsh-subprocess-local' },
    { id: 'ui-cua', name: '@deepseek-ai/dsh-cua', disabled: false },
    { id: 'cua-runtime', name: '@deepseek-ai/dsh-cua/runtime-group', group: true, config: [
      { id: 'cua-macos', name: '@deepseek-ai/dsh-cua-macos', config: { agentPreset: 'ptc' } },
      { id: 'cua-windows', name: '@deepseek-ai/dsh-cua-windows', config: { agentPreset: 'ptc' } },
    ] },
  ]
  const rows = applyEntryPatches(base, patches, message => { warnings.push(message) }).data as Row[]
  expect(warnings).toEqual([])
  return rows
}
it('isolates the native provider, enables built-in Computer Use with the computer-use skill, and places one overlay before every shared preset consumer', async () => {
  const rows = patched()
  expect(rows.find(row => row.id === 'subprocess')).toMatchObject({ isolate: { subprocess: 'dsh-superagent-native' } })
  expect(rows.find(row => row.id === 'ui-cua')).toMatchObject({ config: { enabled: true } })
  const cuaRuntime = flat(rows.filter(row => row.id === 'cua-runtime'))
  expect(cuaRuntime.find(row => row.id === 'cua-macos')).toMatchObject({ config: { agentPreset: 'ptc', offerSkill: true } })
  expect(cuaRuntime.find(row => row.id === 'cua-windows')).toMatchObject({ config: { agentPreset: 'ptc', offerSkill: true } })
  expect(rows.find(row => row.id === 'dsh-superagent-subprocess-native')).toMatchObject({
    name: 'dsh-superagent/worker-environment', isolate: { subprocess: 'dsh-superagent-native' }, config: { mode: 'capture' },
  })
  expect(rows.find(row => row.id === 'dsh-superagent-subprocess')).toEqual({
    id: 'dsh-superagent-subprocess', name: 'dsh-superagent/worker-environment', config: { mode: 'overlay' },
  })
  const manifest = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'))
  expect(manifest.exports['./worker-environment']).toBe('./lib/worker-environment.js')
})

/** Every plugin row of a preset, those inside groups too. */
const flat = (rows: readonly Row[]): Row[] => rows.flatMap(row => [row, ...Array.isArray(row.config) ? flat(row.config) : []])

/** A preset the patch defines, by its id. */
const presetOf = (rows: readonly Row[], id: string) => rows.map(row => row.config as { id?: string; order?: number; plugins: Row[] })
  .find(config => config?.id === id)!

it('defines the worker preset Executor Sessions run under, with 5-second backgrounding and DSH 0.3.0 work tools', async () => {
  const rows = patched()
  expect(rows.map(row => row.id)).toEqual(['subprocess', 'ui-cua', 'cua-runtime', 'dsh-superagent-subprocess-native',
    'dsh-superagent-subprocess', 'dsh-superagent', 'dsh-superagent-github', 'dsh-superagent-feishu',
    'dsh-superagent-worker-preset', 'dsh-superagent-router-preset', 'dsh-superagent-watchdog-preset'])
  const preset = presetOf(rows, WORKER_PRESET)
  expect(preset.id).toBe(WORKER_PRESET)
  const plugins = flat(preset.plugins)
  const named = (name: string) => plugins.filter(row => row.name === name).map(row => row.config)
  expect(named('@deepseek-ai/dsh-bash-sandbox')).toEqual([{ timeoutMs: 5000, maxTimeoutMs: 5000 }])
  expect(named('@deepseek-ai/dsh-pwsh-sandbox')).toEqual([{ timeoutMs: 5000, maxTimeoutMs: 5000 }])
  expect(named('@deepseek-ai/dsh-tool-jobs')).toEqual([{ waitTimeoutMs: 5000, maxWaitTimeoutMs: 5000 }])
  expect(named('@deepseek-ai/dsh-tool-web')).toEqual([expect.objectContaining({ fetch: true })])
  // Spawned subagents run under standard (60 s shell timeout); forked subagents reuse KV cache under this preset.
  expect(named('@deepseek-ai/dsh-tool-subagent')).toEqual([
    expect.objectContaining({ provider: 'spawn', agentPreset: 'standard' }),
    expect.objectContaining({ provider: 'fork', toolName: 'subagent_fork' }),
  ])
  // What a worker needs (including DSH 0.3.0 tool-document and tool-cordis), and none of what asks a person, presents, plans,
  // changes the profile, schedules, sets goals or runs workflows.
  for (const name of ['@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-fs-search', '@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-skill',
    '@deepseek-ai/dsh-tool-todo', '@deepseek-ai/dsh-tool-subagent', '@deepseek-ai/dsh-tool-subagent-control', '@deepseek-ai/dsh-tool-document',
    '@deepseek-ai/dsh-tool-cordis', '@deepseek-ai/dsh-compaction-basic', '@deepseek-ai/dsh-compaction-tool-result-pruner',
    '@deepseek-ai/dsh-agent-instructions']) expect(named(name).length, name).toBeGreaterThan(0)
  const names = plugins.map(row => row.name)
  for (const name of ['@deepseek-ai/dsh-tool-ask-user', '@deepseek-ai/dsh-tool-present', '@deepseek-ai/dsh-plan-mode', '@deepseek-ai/dsh-plugin-manager/tools',
    '@deepseek-ai/dsh-plugin-market/tools', '@deepseek-ai/dsh-tool-schedule', '@deepseek-ai/dsh-tool-goal', '@deepseek-ai/dsh-command-goal',
    '@deepseek-ai/dsh-tool-workflow', '@deepseek-ai/dsh-workflow-ptc']) expect(names).not.toContain(name)
})

it('defines the router preset the main Session runs under: the worker\'s 5-second shell and job waits, and only the tools it uses', async () => {
  const rows = patched()
  const router = presetOf(rows, ROUTER_PRESET), worker = presetOf(rows, WORKER_PRESET)
  expect(router.order).toBe(91)
  const plugins = flat(router.plugins)
  const named = (preset: Row[], name: string) => preset.filter(row => row.name === name).map(row => row.config)
  for (const name of ['@deepseek-ai/dsh-bash-sandbox', '@deepseek-ai/dsh-pwsh-sandbox', '@deepseek-ai/dsh-tool-jobs']) {
    expect(named(plugins, name), name).toEqual(named(flat(worker.plugins), name))
  }
  // The tools its allow list keeps: skill, bash, read, read_image and the job tools; the file tools only read (apply_patch stays off).
  for (const name of ['@deepseek-ai/dsh-tool-skill', '@deepseek-ai/dsh-skill-filesystem', '@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-jobs',
    '@deepseek-ai/dsh-agent-instructions', '@deepseek-ai/dsh-time-context', '@deepseek-ai/dsh-compaction-basic',
    '@deepseek-ai/dsh-compaction-tool-result-pruner']) expect(named(plugins, name).length, name).toBeGreaterThan(0)
  expect(named(plugins, '@deepseek-ai/dsh-tool-fs')).toEqual([{ write: false, edit: false }])
  const names = plugins.map(row => row.name)
  for (const name of ['@deepseek-ai/dsh-tool-subagent', '@deepseek-ai/dsh-tool-subagent-control', '@deepseek-ai/dsh-tool-web', '@deepseek-ai/dsh-tool-fs-search',
    '@deepseek-ai/dsh-tool-document', '@deepseek-ai/dsh-tool-cordis', '@deepseek-ai/dsh-tool-todo', '@deepseek-ai/dsh-tool-ask-user',
    '@deepseek-ai/dsh-tool-present', '@deepseek-ai/dsh-plan-mode', '@deepseek-ai/dsh-plugin-manager/tools', '@deepseek-ai/dsh-plugin-market/tools',
    '@deepseek-ai/dsh-tool-schedule', '@deepseek-ai/dsh-tool-goal', '@deepseek-ai/dsh-command-goal', '@deepseek-ai/dsh-tool-workflow',
    '@deepseek-ai/dsh-workflow-ptc']) expect(names, name).not.toContain(name)
})

it('defines the watchdog preset: a control loop with read-only file tools, a shell, job tools, runtime inspection and the team skills', async () => {
  const rows = patched()
  const watchdog = presetOf(rows, WATCHDOG_PRESET)
  expect(watchdog.order).toBe(92)
  const plugins = flat(watchdog.plugins)
  const named = (name: string) => plugins.filter(row => row.name === name).map(row => row.config)
  for (const name of ['@deepseek-ai/dsh-bash-sandbox', '@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-jobs',
    '@deepseek-ai/dsh-skill-filesystem', '@deepseek-ai/dsh-tool-skill', '@deepseek-ai/dsh-tool-cordis', '@deepseek-ai/dsh-compaction-basic'])
    expect(named(name).length, name).toBeGreaterThan(0)
  expect(named('@deepseek-ai/dsh-tool-fs')).toEqual([{ write: false, edit: false }])
  for (const name of ['@deepseek-ai/dsh-tool-subagent', '@deepseek-ai/dsh-tool-web', '@deepseek-ai/dsh-tool-document', '@deepseek-ai/dsh-tool-ask-user',
    '@deepseek-ai/dsh-tool-schedule']) expect(named(name), name).toEqual([])
})
