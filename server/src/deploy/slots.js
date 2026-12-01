import { join } from 'node:path'
import { existsSync, renameSync, rmSync } from 'node:fs'
import { rm, cp } from 'node:fs/promises'
import { systemEnvBase } from '../lib/shell.js'

// Two build places for a container or static project: `source/`, what runs
// (and what Freight shows), and `source.next/`, where a deploy fetches and
// builds. Only a build that worked is swapped in, by renames, so a failed
// one never touches the files the running app has mounted at /app — that
// mount follows the directory it was made on, wherever its name goes.
//
// A deploy makes its next slot as a copy of what runs (`seedNextSlot`), so
// a build that keeps its own cache in the tree — installed packages, a
// bundler's output, "only what changed" — finds what the last build left.
// A `source.next/` that is there when a deploy starts is a build that did
// not make it — it failed, or its version never came up and was swapped
// back out — and the retry carries on in it, uncopied.
//
// Copying a whole tree for every deploy is slow, so where the server has
// rsync the build a deploy replaced is kept, as `source.prev/`
// (`retirePreviousBuild`), and the next copy is made out of it: only what
// the last build changed is carried over, files of the same size and time
// being left alone. Two places between deploys then, for a copy that takes
// seconds. Without rsync the replaced build is removed and every copy is a
// whole one: one place between deploys.
//
// Two more names, both short-lived and removed wherever they are found:
// `source.next.tmp/`, a copy under way (a slot is only ever a whole copy,
// renamed in), and `source.old/`, a build being removed.
//
// pm2 projects — the panel itself among them — still build in `source/`:
// a host process may keep files in its working directory, and the panel is
// started from its own checkout's ecosystem file.

export const usesSlots = project => project.runtime === 'container' || project.runtime === 'static'

export const nextSlot = dirs => `${dirs.source}.next`
export const previousSlot = dirs => `${dirs.source}.prev`
const copying = dirs => `${nextSlot(dirs)}.tmp`
const leaving = dirs => `${dirs.source}.old`

// The directories a deploy builds in: the next slot, with the project's
// working subdirectory under it like `work` is under `source`.
export function buildDirs(dirs, project) {
  const source = nextSlot(dirs)
  return { ...dirs, source, work: project.cwd ? join(source, project.cwd) : source }
}

// The next slot becomes `source/`, and what was there becomes the next slot.
// Run again, it swaps them back. Returns whether there was a `source/`
// before — something to go back to. A failure on the way puts the names
// back as they were.
export function swapSlots(dirs) {
  const live = dirs.source
  const next = nextSlot(dirs)
  const aside = `${live}.swap`
  rmSync(aside, { recursive: true, force: true })
  if (!existsSync(live)) {
    renameSync(next, live)
    return false
  }
  renameSync(live, aside)
  try {
    renameSync(next, live)
  } catch (err) {
    renameSync(aside, live)
    throw err
  }
  renameSync(aside, next)
  return true
}

// A copying tool run to its end, within the time given. Args array, the
// sanitized environment, and only the last line it complained with.
async function run(cmd, timeoutMs) {
  const proc = Bun.spawn(cmd, { env: systemEnvBase(), stdout: 'ignore', stderr: 'pipe' })
  let late = false
  const timer = timeoutMs > 0 ? setTimeout(() => { late = true; proc.kill() }, timeoutMs) : null
  try {
    const err = await new Response(proc.stderr).text()
    const code = await proc.exited
    if (late) throw new Error(`not done after ${Math.round(timeoutMs / 1000)} s`)
    if (code !== 0) throw new Error(err.trim().split('\n').pop()?.slice(0, 200) || `${cmd[0]} exited with ${code}`)
  } finally {
    clearTimeout(timer)
  }
}

// Everything in `from`, as it is, into a new `to`. On Linux by cp: links
// stay links (a build may hard-link its output, and a symlink is never
// followed), and a filesystem that can share blocks does (`--reflink`), so
// the copy costs next to nothing there. Elsewhere — a developer's machine —
// a plain copy: hard links become files of their own, and no time limit.
async function copyTree(from, to, timeoutMs) {
  if (process.platform !== 'linux') return cp(from, to, { recursive: true, verbatimSymlinks: true })
  await run(['cp', '-a', '--reflink=auto', '--', from, to], timeoutMs)
}

// `to`, an older copy, made the same as `from`: what differs in size or
// time is copied, what `from` no longer has is deleted, the rest is not
// read. Sound because every copy here keeps the files' times, and a build
// that changes a file gives it a new one. Links as in copyTree.
async function syncTree(from, to, timeoutMs) {
  await run(['rsync', '-aH', '--delete', '--', `${from}/`, `${to}/`], timeoutMs)
}

// The way to make a copy out of an older one, where the server has it —
// what decides whether a replaced build is kept. Not on Windows, where an
// rsync that is there reads paths its own way.
export const syncTool = () => (process.platform !== 'win32' && Bun.which('rsync') ? syncTree : null)

// The next slot made, as a copy of what runs — unless one is there (a build
// to carry on in) or nothing runs yet (the deploy clones). Out of the kept
// previous build when there is one and a `sync` to do it with, else whole.
// Made under another name and renamed in, so a copy that was cut short is
// never taken for a slot — though it is as good an older copy as any to
// sync into. Resolves to `{ ms, synced }`, or null when nothing was copied;
// a copy that fails leaves no next slot and throws. `onStart({ synced })`
// is called when there is a copy to make, before it is made.
export async function seedNextSlot(dirs, { copy = copyTree, sync = syncTool(), timeoutMs = 0, onStart = () => {} } = {}) {
  const next = nextSlot(dirs)
  if (!existsSync(dirs.source) || existsSync(next)) return null
  const tmp = copying(dirs)
  const prev = previousSlot(dirs)
  const started = Date.now()
  let synced = false
  try {
    if (sync && !existsSync(tmp) && existsSync(prev)) renameSync(prev, tmp)
    synced = Boolean(sync && existsSync(tmp))
    onStart({ synced }) // it may take a while: said before, not only after
    if (synced) {
      await sync(dirs.source, tmp, timeoutMs)
    } else {
      await rm(tmp, { recursive: true, force: true })
      await copy(dirs.source, tmp, timeoutMs)
    }
    renameSync(tmp, next)
  } catch (err) {
    await rm(tmp, { recursive: true, force: true }).catch(() => {})
    throw err
  }
  return { ms: Date.now() - started, synced }
}

// After a deploy that went in: the build it replaced, left in the next slot
// by the swap. With `keep` it becomes the previous build, for the next copy
// to be made out of; without, it is removed — renamed away first, so what
// cannot be removed is never left behind as half a slot. Throws what a
// removal threw; the leftovers go with the next deploy that gets here.
export async function retirePreviousBuild(dirs, { keep = Boolean(syncTool()) } = {}) {
  const old = leaving(dirs)
  const next = nextSlot(dirs)
  const prev = previousSlot(dirs)
  await rm(old, { recursive: true, force: true })
  // One that is still there was not used for this deploy's copy: stale.
  if (existsSync(prev)) {
    renameSync(prev, old)
    await rm(old, { recursive: true, force: true })
  }
  if (!existsSync(next)) return
  if (keep) return renameSync(next, prev)
  renameSync(next, old)
  await rm(old, { recursive: true, force: true })
}

// A project that builds in place again (now a pm2 process) has no use for
// the other places.
export function dropNextSlot(dirs) {
  for (const dir of [nextSlot(dirs), previousSlot(dirs), copying(dirs), leaving(dirs), `${dirs.source}.swap`]) {
    rmSync(dir, { recursive: true, force: true })
  }
}
