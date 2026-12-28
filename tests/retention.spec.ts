/** Workspace retention helpers: due times, containment inside the pinned root, and removal that never follows a symbolic link. */
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Ticket } from '../src/core/index.ts'
import { awaitsResume, containedDirectory, removeTicketDirectory, retentionDue, RetentionRefused } from '../src/executor/retention.ts'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) {
    if (!directory.startsWith(join(tmpdir(), 'retention-'))) throw new Error('Unexpected test cleanup path')
    rmSync(directory, { recursive: true, force: true })
  }
})
/** A temporary area with an environment root, a Ticket directory inside it, and a shared knowledge base outside it. */
function area() {
  const base = mkdtempSync(join(tmpdir(), 'retention-')); directories.push(base)
  const root = join(base, 'work'), kb = join(base, 'alerts-kb'), directory = join(root, 'triage-0123456789ab')
  mkdirSync(join(kb, 'runbooks'), { recursive: true }); writeFileSync(join(kb, 'runbooks', 'redis.md'), 'keep me')
  mkdirSync(directory, { recursive: true })
  return { base, root, kb, directory, name: 'triage-0123456789ab' }
}
const HOUR = 3_600_000

describe('retentionDue', () => {
  const ended = { ended: { at: '2026-12-01T00:00:00.000Z', by: 'executor' as const, outcome: 'completed' as const } }
  const at = Date.parse('2026-12-01T00:00:00.000Z')
  it('is due once the retention hours have passed since the end, and never for an open Ticket or a kept-forever environment', () => {
    expect(retentionDue(ended, 24, at + 24 * HOUR)).toBe(true)
    expect(retentionDue(ended, 24, at + 24 * HOUR - 1)).toBe(false)
    expect(retentionDue(ended, null, at + 1e12)).toBe(false)
    expect(retentionDue(ended, undefined, at + 1e12)).toBe(false)
    expect(retentionDue({}, 1, at + 1e12)).toBe(false)
    expect(retentionDue({ ended: { ...ended.ended, at: 'not a date' } }, 1, at + 1e12)).toBe(false)
  })
})

describe('awaitsResume', () => {
  const inputs: Ticket['inputs'] = [
    { id: 'person', kind: 'trigger', triggerId: 't1', at: 'now', human: true },
    { id: 'bot', kind: 'trigger', triggerId: 't2', at: 'now' },
    { id: 'context', kind: 'trigger', triggerId: 't3', at: 'now', human: true, context: true },
  ]
  it('holds only for an undelivered message from a person on one of the Ticket\'s own Threads', () => {
    expect(awaitsResume({ inputs, undelivered: ['person'] })).toBe(true)
    expect(awaitsResume({ inputs, undelivered: ['bot', 'context'] })).toBe(false)
    expect(awaitsResume({ inputs, undelivered: [] })).toBe(false)
  })
})

describe('containedDirectory', () => {
  it('accepts the Ticket directory directly inside its root, and reports a missing one as absent', async () => {
    const { root, directory, name } = area()
    await expect(containedDirectory(directory, root, name, realpathSync(directory))).resolves.toBe(true)
    await expect(containedDirectory(directory, root, name)).resolves.toBe(true)
    rmSync(directory, { recursive: true })
    await expect(containedDirectory(directory, root, name)).resolves.toBe(false)
  })
  it('refuses a directory that is not its name directly inside the root, or the root itself', async () => {
    const { base, root, directory, name } = area()
    for (const [path, entry] of [[join(base, name), name], [join(root, 'nested', name), name], [`${root}/../${name}`, name],
      [directory, 'other-name'], [root, 'work'], [join(root, '..'), '..'], ['relative/' + name, name]] as const) {
      await expect(containedDirectory(path, root, entry), path).rejects.toBeInstanceOf(RetentionRefused)
    }
  })
  it('refuses a root swapped for a link to a shared directory since the Ticket was prepared', async () => {
    const { root, kb, directory, name } = area()
    const canonical = realpathSync(directory)
    // The operator's root is replaced by a link into the shared knowledge base, which holds an entry of the same name.
    rmSync(root, { recursive: true }); mkdirSync(join(kb, name)); symlinkSync(kb, root)
    await expect(containedDirectory(directory, root, name, canonical)).rejects.toThrow(/not .* where it was prepared/)
    expect(existsSync(join(kb, name))).toBe(true)
  })
  it('accepts a link in the Ticket directory\'s place, which removal unlinks without following', async () => {
    const { root, kb, directory, name } = area()
    rmSync(directory, { recursive: true }); symlinkSync(kb, directory)
    await expect(containedDirectory(directory, root, name, '/somewhere/else')).resolves.toBe(true)
  })
  it('refuses a file in the Ticket directory\'s place', async () => {
    const { root, directory, name } = area()
    rmSync(directory, { recursive: true }); writeFileSync(directory, 'not a directory')
    await expect(containedDirectory(directory, root, name)).rejects.toBeInstanceOf(RetentionRefused)
  })
})

describe('removeTicketDirectory', () => {
  it('removes a scratch directory and the links inside it, never what the links point to', async () => {
    const { kb, directory } = area()
    symlinkSync(kb, join(directory, 'kb'))
    mkdirSync(join(directory, 'notes')); symlinkSync(join(kb, 'runbooks'), join(directory, 'notes', 'runbooks'))
    symlinkSync(join(kb, 'runbooks', 'redis.md'), join(directory, 'redis.md'))
    writeFileSync(join(directory, 'report.md'), 'triage')
    const worktree = vi.fn(async () => {})
    await expect(removeTicketDirectory(directory, worktree)).resolves.toBe('directory')
    expect(existsSync(directory)).toBe(false)
    expect(readFileSync(join(kb, 'runbooks', 'redis.md'), 'utf8')).toBe('keep me')
    expect(worktree).not.toHaveBeenCalled()
  })
  it('unlinks a link in the Ticket directory\'s place without touching its target', async () => {
    const { kb, directory } = area()
    rmSync(directory, { recursive: true }); symlinkSync(kb, directory)
    await expect(removeTicketDirectory(directory, async () => {})).resolves.toBe('link')
    expect(() => lstatSync(directory)).toThrow()
    expect(readFileSync(join(kb, 'runbooks', 'redis.md'), 'utf8')).toBe('keep me')
  })
  it('reports a missing directory as absent', async () => {
    const { directory } = area()
    rmSync(directory, { recursive: true })
    await expect(removeTicketDirectory(directory, async () => {})).resolves.toBe('absent')
  })
  it('lets git remove a linked worktree so the repository forgets it, keeping the branch', async () => {
    const { base, root, kb } = area()
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t',
        GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } })
    const clone = join(base, 'clone'); mkdirSync(clone)
    git(clone, 'init', '-q'); git(clone, 'commit', '-q', '--allow-empty', '-m', 'init')
    const directory = join(root, 'fix-label-0123456789ab')
    git(clone, 'worktree', 'add', '-q', '-b', 'agent/fix-label', directory)
    symlinkSync(kb, join(directory, 'kb')); writeFileSync(join(directory, 'untracked.txt'), 'scratch')
    const worktree = vi.fn(async () => { git(directory, 'worktree', 'remove', '--force', '.') })
    await expect(removeTicketDirectory(directory, worktree)).resolves.toBe('worktree')
    expect(worktree).toHaveBeenCalledTimes(1)
    expect(existsSync(directory)).toBe(false)
    expect(git(clone, 'worktree', 'list', '--porcelain')).not.toContain('fix-label-0123456789ab')
    expect(git(clone, 'branch', '--list', 'agent/fix-label')).toContain('agent/fix-label')
    expect(readFileSync(join(kb, 'runbooks', 'redis.md'), 'utf8')).toBe('keep me')
  })
  it('leaves a linked worktree in place when git cannot remove it', async () => {
    const { directory } = area()
    writeFileSync(join(directory, '.git'), 'gitdir: /nowhere/.git/worktrees/x\n')
    await expect(removeTicketDirectory(directory, async () => { throw new Error('environment disabled') })).rejects.toThrow('environment disabled')
    expect(existsSync(join(directory, '.git'))).toBe(true)
  })
})
