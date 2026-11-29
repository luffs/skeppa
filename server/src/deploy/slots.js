import { join } from 'node:path'
import { existsSync, renameSync, rmSync } from 'node:fs'

// Two build places for a container or static project: `source/`, what runs
// (and what Freight shows), and `source.next/`, where a deploy fetches and
// builds. Only a build that worked is swapped in, by renames, so a failed
// one never touches the files the running app has mounted at /app — that
// mount follows the directory it was made on, wherever its name goes. The
// build that ran before stays in `source.next/` until the next deploy
// builds over it: one step back without building again (a rollback).
//
// pm2 projects — the panel itself among them — still build in `source/`:
// a host process may keep files in its working directory, and the panel is
// started from its own checkout's ecosystem file.

export const usesSlots = project => project.runtime === 'container' || project.runtime === 'static'

export const nextSlot = dirs => `${dirs.source}.next`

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

// A project that builds in place again (now a pm2 process) has no use for
// the second place.
export function dropNextSlot(dirs) {
  rmSync(nextSlot(dirs), { recursive: true, force: true })
  rmSync(`${dirs.source}.swap`, { recursive: true, force: true })
}
