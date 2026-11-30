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
// Between deploys there is one place. A deploy makes the second as a copy
// of what runs (`seedNextSlot`), so a build that keeps its own cache in the
// tree — installed packages, a bundler's output, "only what changed" — finds
// what the last build left; builds there; and once the new version is in,
// the build it replaced is removed (`dropPreviousBuild`). A `source.next/`
// that is there when a deploy starts is therefore a build that did not make
// it — it failed, or its version never came up and was swapped back out —
// and the retry carries on in it.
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

// Everything in `from`, as it is, into a new `to`. On Linux by cp: links
// stay links (a build may hard-link its output, and a symlink is never
// followed), and a filesystem that can share blocks does (`--reflink`), so
// the copy costs next to nothing there. Elsewhere — a developer's machine —
// a plain copy: hard links become files of their own, and no time limit.
async function copyTree(from, to, timeoutMs) {
  if (process.platform !== 'linux') return cp(from, to, { recursive: true, verbatimSymlinks: true })
  const proc = Bun.spawn(['cp', '-a', '--reflink=auto', '--', from, to], { env: systemEnvBase(), stdout: 'ignore', stderr: 'pipe' })
  let late = false
  const timer = timeoutMs > 0 ? setTimeout(() => { late = true; proc.kill() }, timeoutMs) : null
  try {
    const err = await new Response(proc.stderr).text()
    const code = await proc.exited
    if (late) throw new Error(`not done after ${Math.round(timeoutMs / 1000)} s`)
    if (code !== 0) throw new Error(err.trim().split('\n').pop()?.slice(0, 200) || `cp exited with ${code}`)
  } finally {
    clearTimeout(timer)
  }
}

// The next slot made, as a copy of what runs — unless one is there (a build
// to carry on in) or nothing runs yet (the deploy clones). Copied under
// another name and renamed in, so a copy that was cut short is never taken
// for a slot. Resolves to how long it took, or null when nothing was
// copied; a copy that fails leaves no next slot and throws.
export async function seedNextSlot(dirs, { copy = copyTree, timeoutMs = 0 } = {}) {
  const next = nextSlot(dirs)
  if (!existsSync(dirs.source) || existsSync(next)) return null
  const tmp = copying(dirs)
  const started = Date.now()
  await rm(tmp, { recursive: true, force: true })
  try {
    await copy(dirs.source, tmp, timeoutMs)
    renameSync(tmp, next)
  } catch (err) {
    await rm(tmp, { recursive: true, force: true }).catch(() => {})
    throw err
  }
  return { ms: Date.now() - started }
}

// After a deploy that went in: the build it replaced, left in the next slot
// by the swap, is removed. Renamed away first, so whatever cannot be removed
// is never left behind as half a slot. Throws what the removal threw; the
// leftovers go with the next deploy that gets here.
export async function dropPreviousBuild(dirs) {
  const old = leaving(dirs)
  await rm(old, { recursive: true, force: true })
  if (!existsSync(nextSlot(dirs))) return
  renameSync(nextSlot(dirs), old)
  await rm(old, { recursive: true, force: true })
}

// A project that builds in place again (now a pm2 process) has no use for
// the second place.
export function dropNextSlot(dirs) {
  for (const dir of [nextSlot(dirs), copying(dirs), leaving(dirs), `${dirs.source}.swap`]) {
    rmSync(dir, { recursive: true, force: true })
  }
}
