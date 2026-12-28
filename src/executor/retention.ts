/**
 * Workspace retention: when an ended Ticket's directory is due for removal under its environment's `retentionHours`, the
 * checks that keep a removal inside the environment's pinned root, and the removal itself, which never follows a symbolic link.
 * DshExecutor runs the sweep and alone writes the preparation and removal markers.
 */
import { lstat, realpath, rm, unlink } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import type { Ticket } from '../core/index.ts'

/** How long after startup the first sweep runs, how often sweeps repeat, and how many directories one sweep removes at most. */
export const RETENTION_FIRST_MS = 60_000, RETENTION_SWEEP_MS = 10 * 60_000, RETENTION_BATCH = 20
/** Consecutive failed removals of one Ticket's directory before the `workspaces` health entry reports an error. */
export const RETENTION_FAILURES = 3
const HOUR_MS = 3_600_000

/** Whether an ended Ticket's directory is due for removal at `now`: its environment keeps directories `hours` after the end. */
export function retentionDue(ticket: Pick<Ticket, 'ended'>, hours: number | null | undefined, now: number): boolean {
  if (!ticket.ended || hours === null || hours === undefined) return false
  const ended = Date.parse(ticket.ended.at)
  return Number.isFinite(ended) && ended + hours * HOUR_MS <= now
}
/** Whether a person's message waits for an ended Ticket, which the next pass resumes it with: its directory is about to be used. */
export const awaitsResume = (ticket: Pick<Ticket, 'inputs' | 'undelivered'>): boolean => ticket.undelivered.some(id => {
  const input = ticket.inputs.find(item => item.id === id)
  return input?.kind === 'trigger' && !!input.human && !input.context
})

/** Thrown when a Ticket directory is not where its pinned root says it must be; the directory is left alone. */
export class RetentionRefused extends Error {}
const missing = (error: unknown): boolean => (error as { code?: unknown } | undefined)?.code === 'ENOENT'

/**
 * Checks that `directory` is the entry `name` directly inside `root`, by path and canonically. A symbolic link in its place
 * passes, since a removal unlinks only the link. For a directory, the realpath of its parent must be the realpath of the root,
 * and its realpath must be `canonical`, the path its preparation recorded, when one was recorded: a root or parent swapped
 * for a symbolic link elsewhere since preparation is refused.
 * Returns false when nothing exists there, true when it may be removed.
 * @throws RetentionRefused when the directory lies anywhere else or is not a directory.
 */
export async function containedDirectory(directory: string, root: string, name: string, canonical?: string): Promise<boolean> {
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\0')) throw new RetentionRefused(`Not a Ticket directory name: ${name}`)
  if (!directory.startsWith('/') || !root.startsWith('/') || resolve(directory) !== directory || basename(directory) !== name
    || resolve(dirname(directory)) !== resolve(root)) {
    throw new RetentionRefused(`${directory} is not the Ticket directory ${name} directly inside ${root}`)
  }
  const stats = await lstat(directory).catch((error: unknown) => { if (missing(error)) return undefined; throw error })
  if (!stats) return false
  if (stats.isSymbolicLink()) return true
  if (!stats.isDirectory()) throw new RetentionRefused(`${directory} is not a directory`)
  const [parent, base, real] = await Promise.all([realpath(dirname(directory)), realpath(root), realpath(directory)])
  if (parent !== base) throw new RetentionRefused(`${directory} resolves to ${parent}, outside the environment root ${base}`)
  if (canonical !== undefined && real !== canonical) {
    throw new RetentionRefused(`${directory} now resolves to ${real}, not ${canonical} where it was prepared`)
  }
  return true
}

/** What a removal found: nothing, a symbolic link it unlinked, a linked git worktree, or a plain directory. */
export type Removed = 'absent' | 'link' | 'worktree' | 'directory'
/**
 * Removes a Ticket directory without following symbolic links: a link in its place is unlinked, and links inside it are
 * removed themselves, never what they point to (Node's `rm` uses `lstat`). A linked git worktree, whose `.git` is a file,
 * is first removed through `worktree`, which runs `git worktree remove` so the repository forgets it; what git leaves is
 * removed after. Call only after `containedDirectory` returned true.
 */
export async function removeTicketDirectory(directory: string, worktree: () => Promise<void>): Promise<Removed> {
  const stats = await lstat(directory).catch((error: unknown) => { if (missing(error)) return undefined; throw error })
  if (!stats) return 'absent'
  if (stats.isSymbolicLink()) { await unlink(directory); return 'link' }
  if (!stats.isDirectory()) throw new RetentionRefused(`${directory} is not a directory`)
  const git = await lstat(join(directory, '.git')).catch(() => undefined)
  if (git?.isFile()) {
    await worktree()
    await rm(directory, { recursive: true, force: true })
    return 'worktree'
  }
  await rm(directory, { recursive: true, force: true })
  return 'directory'
}
