import { posix, join } from 'node:path'
import { mkdirSync, writeFileSync, chmodSync } from 'node:fs'
import { createContainerClient } from './client.js'
import { createContainerEnsuringImage, materializeImage } from './images.js'
import { projectEngineNetworks, ensureProjectNetworks } from './networks.js'
import { tailFile } from '../lib/tail.js'
import { mountBinds } from '../lib/mounts.js'

// App containers ("container" runtime): stateless and rebuilt on every deploy.
// The git working copy is mounted read-only at /app, the durable shared/ dir
// writable at /data, the routed port is published on localhost only, and the
// env travels in the create request body — the container inherits nothing
// from the host. Host directories an admin mounted in (projects.mounts, a
// network share say) come after those, checked on their real paths first. Crash restarts are the engine's job (on-failure, capped like
// pm2's max_restarts); starting at boot stays panel-driven (deploy/resurrect
// honoring auto_start), so "stopped stays stopped" works the same as for pm2.

export function appContainerName(slug) {
  return `skeppa-app-${slug}`
}

export function resolveRunImage(config, project) {
  return project.run_image?.trim() || project.build_image?.trim() || config.buildImage
}

const MB = 1024 * 1024

// The shell the start command runs under, as the container's pid 1. A plain
// `sh -c <start>` there never passes SIGTERM on: pid 1 ignores a signal it has
// no handler for, and a shell defers its traps until the foreground command
// ends. So a stop or a deploy never told the app, the engine killed it after
// its grace period, and whatever the app does on stopping (flushing, letting
// go of locks) was left undone. This one runs the command in the background,
// in a subshell that outlives the signal (its trap is reset in what it runs),
// sends SIGTERM to every process in the container on a stop, waits for the
// command to finish, and exits with its status, so the restart policy sees
// the app's own exit code. The command itself is `$1`, never spliced in.
export const START_SHELL = 'trap "trap \'\' TERM INT; kill -TERM 0" TERM INT; ' +
  '(trap : TERM; eval "$1") & app=$!; ' +
  'wait $app; code=$?; while kill -0 $app 2>/dev/null; do wait $app; code=$?; done; exit $code'

// `mounts` are the engine Binds of the project's own mounts (mountBinds).
export function appContainerSpec(config, project, dirs, env, mounts = []) {
  // Naming any network replaces the engine-default (slirp) mode, so the
  // profile decides egress: restricted lists only Internal convoys (no
  // route out), open-with-convoys adds the default bridge for internet,
  // and open-with-host-access asks slirp to expose the host's loopback.
  const nets = projectEngineNetworks(project)
  const port = project.port
  return {
    Image: resolveRunImage(config, project),
    Cmd: ['/bin/sh', '-c', START_SHELL, 'sh', project.start_command],
    Env: Object.entries(env).map(([k, v]) => `${k}=${v}`),
    WorkingDir: posix.join('/app', (project.cwd ?? '').replaceAll('\\', '/')),
    Labels: { 'skeppa.project': project.slug },
    ...(port ? { ExposedPorts: { [`${port}/tcp`]: {} } } : {}),
    ...(nets.length
      ? { NetworkingConfig: { EndpointsConfig: Object.fromEntries(nets.map(n => [n, {}])) } }
      : {}),
    HostConfig: {
      Binds: [`${dirs.source}:/app:ro`, `${dirs.shared}:/data`, ...mounts],
      ...(nets.length
        ? { NetworkMode: nets[0] }
        : project.host_access
          ? { NetworkMode: 'slirp4netns:allow_host_loopback=true' }
          : {}),
      RestartPolicy: { Name: 'on-failure', MaximumRetryCount: 10 },
      // A capped log file instead of the engine default. Podman's default is
      // often journald, whose `tail=N` walks the container's whole journal
      // from the head to find the last N lines — a chatty app makes every
      // log request slower until it outlives the request. A file is tailed
      // from its end, and the cap keeps one noisy app from filling the disk.
      // `json-file` is Docker's name; podman aliases it to k8s-file.
      LogConfig: { Type: 'json-file', Config: { 'max-size': '10m' } },
      // Hard cap, swap included: past the limit the app is OOM-killed and the
      // restart policy brings it back — a leak crashes one project instead of
      // starving the host. No limit set means no cap, as before.
      ...(project.memory_mb
        ? { Memory: project.memory_mb * MB, MemorySwap: project.memory_mb * MB }
        : {}),
      ...(port
        ? { PortBindings: { [`${port}/tcp`]: [{ HostIp: '127.0.0.1', HostPort: String(port) }] } }
        : {}),
    },
  }
}

// Where a deploy keeps the container it replaced until the new one is up:
// stopped, with its own spec and ENV, to be started again as it was.
export const previousContainerName = name => `${name}-previous`

// Remove-and-create: containers are disposable, the DB + shared/ carry all
// state. A missing image is pulled — or, for Shipyard-managed refs when `db`
// is given, rebuilt from its stored Containerfile. Returns the container id.
// `keepPrevious` (a deploy): the old container is stopped and renamed to
// previousContainerName instead of removed — restorePreviousContainer starts
// it again, dropPreviousContainer removes it once the new one is up.
export async function recreateAppContainer({ config, project, dirs, env, onLine = () => {}, client = null, db = null, keepPrevious = false }) {
  const engine = client ?? createContainerClient({ socketPath: config.containerSocket })
  const name = appContainerName(project.slug)
  // Before anything is stopped: a mount that cannot be made refuses the
  // create, and whatever runs now keeps running.
  const mounts = mountBinds(config, project)
  const spec = appContainerSpec(config, project, dirs, env, mounts)
  mkdirSync(dirs.shared, { recursive: true })

  // One an interrupted deploy left aside is no previous version of what runs
  // now: gone before anything can fail, so a put-back never starts it.
  if (keepPrevious) await engine.removeContainer(previousContainerName(name))
  // Convoy networks the spec names must exist before the create call.
  await ensureProjectNetworks(engine, project)
  // So must the image: a pull or a Shipyard build can take minutes, and the
  // app that runs now keeps serving meanwhile instead of being stopped first.
  // A failure here leaves it running.
  if (engine.hasImage && !(await engine.hasImage(spec.Image))) {
    await materializeImage({ engine, image: spec.Image, db, onLine })
  }
  await capturePreviousLogs(engine, name, dirs, onLine)
  // Stopped before it is removed: a forced remove kills the app outright,
  // where a stop sends SIGTERM and gives it its grace period first. One that
  // does not stop is removed anyway — the deploy goes on.
  try {
    await engine.stopContainer(name)
  } catch (err) {
    if (err.status !== 404) onLine(`⚠ the previous container did not stop cleanly: ${err.message}`)
  }
  if (keepPrevious) {
    try {
      await engine.renameContainer(name, previousContainerName(name))
    } catch (err) {
      // 404: nothing ran before, nothing to keep. Anything else (an engine
      // that cannot rename): the deploy goes on the old way, without a
      // container to go back to — never stuck with the old one stopped.
      if (err.status !== 404) {
        onLine(`⚠ could not set the previous container aside (${err.message}) — removed instead; a failed start cannot bring it back`)
        await engine.removeContainer(name)
      }
    }
  } else {
    await engine.removeContainer(name)
  }
  const id = await createContainerEnsuringImage({ engine, name, spec, db, onLine })
  await engine.startContainer(id)
  return id
}

// The container a deploy kept aside, back under its own name and started:
// whatever the new one was is removed first. false when none was kept.
export async function restorePreviousContainer(engine, name) {
  const previous = previousContainerName(name)
  if (!(await engine.inspectContainer(previous))) return false
  await engine.removeContainer(name)
  await engine.renameContainer(previous, name)
  await engine.startContainer(name)
  return true
}

export async function dropPreviousContainer(engine, name) {
  await engine.removeContainer(previousContainerName(name))
}

// One raw CPU reading from a stats sample, for live/cpumeter.js to turn into
// a percentage against the panel's previous reading — never against the
// sample's own precpu_stats, whose moment is the engine's choice. `at` is the
// engine's timestamp for the reading (an unset Go time parses to year 1, so
// anything implausible falls back to now); `key` names this run of the
// container, since its CPU counter restarts with it. null without a counter.
const PLAUSIBLE_MS = Date.parse('2000-01-01T00:00:00Z')
export function cpuSample(stats, inspect, now = Date.now()) {
  const total = stats?.cpu_stats?.cpu_usage?.total_usage
  if (typeof total !== 'number') return null
  const read = Date.parse(stats.read ?? '')
  return {
    key: `${inspect?.Id ?? ''}@${inspect?.State?.StartedAt ?? ''}`,
    total,
    at: read > PLAUSIBLE_MS ? read : now,
  }
}

// The container's stats in the same shape the poller reports for pm2
// processes, so LiveState and the UI need no second vocabulary — except CPU,
// which comes back as a raw `cpuSample` for the poller's meter to finish.
// Returns null when the container does not exist ("not started").
export async function appLiveStats(engine, name) {
  const inspect = await engine.inspectContainer(name)
  if (!inspect) return null
  const state = inspect.State ?? {}
  const status = state.Running ? 'online' : state.Restarting ? 'launching' : 'stopped'
  let memory = null
  let sample = null
  if (state.Running) {
    const stats = await engine.statsContainer(name).catch(() => null)
    if (stats) {
      memory = stats.memory_stats?.usage ?? null
      sample = cpuSample(stats, inspect)
    }
  }
  return {
    status,
    uptime: state.Running && state.StartedAt ? Date.parse(state.StartedAt) : null,
    memory,
    cpuSample: sample,
    restarts: inspect.RestartCount ?? null,
    pid: state.Running ? state.Pid ?? null : null,
  }
}

// Recent container logs in the exact response shape the pm2 log routes
// return, so one UI component fits both runtimes. A container that does not
// exist yet reports `missing` streams instead of failing the request.
//
// The engine's tail counts lines of both streams together, so an app that is
// busy on stderr would leave the Output tab empty (and the other way round).
// More is asked for than is shown, and each stream keeps its own last lines.
const LOG_TAIL_FACTOR = 20
const LOG_TAIL_MAX = 20000
const lastLines = (text, lines) => {
  if (!text) return ''
  const all = text.split('\n')
  return all.length > lines ? all.slice(-lines).join('\n') : text
}

export async function appLogResponse(engine, name, lines) {
  const wrap = (text, missing = false) => ({
    path: null,
    text,
    truncated: text ? text.split('\n').length >= lines : false,
    missing,
  })
  try {
    const { out, err } = await engine.tailLogs(name, Math.min(lines * LOG_TAIL_FACTOR, LOG_TAIL_MAX))
    return { name, lines, out: wrap(lastLines(out, lines)), err: wrap(lastLines(err, lines)) }
  } catch (err) {
    if (err.status !== 404) throw err
    return { name, lines, out: wrap('', true), err: wrap('', true) }
  }
}

// The single-slot post-mortem file, next to source/ and shared/. Named here
// so the code that writes it and the route that serves it cannot drift.
export const PREV_LOG_FILE = 'container.prev.log'
export const prevLogPath = dirs => join(dirs.root, PREV_LOG_FILE)

// The post-mortem in the same envelope the live log routes use, so the UI
// can treat it as a third stream. `dirs` is null for a container the panel
// does not own — that reports `missing` rather than failing, so the tab
// renders exactly as it does for a project not yet redeployed.
export async function previousLogResponse(dirs, lines) {
  if (!dirs) return { lines, prev: { path: null, text: '', truncated: false, missing: true } }
  const path = prevLogPath(dirs)
  return { lines, prev: { path, ...(await tailFile(path, { lines })) } }
}

// The tail of the outgoing container's output, written next to source/ and
// shared/ before the recreate deletes it with the container — the only
// post-mortem there is for "it crashed and then I deployed". One file,
// overwritten each time: the previous container, nothing older. Best-effort
// by design; a missing container or unreadable logs must never block the
// deploy itself.
export async function capturePreviousLogs(engine, name, dirs, onLine = () => {}) {
  let tail
  try {
    tail = await engine.tailLogs(name, 2000)
  } catch {
    return null // no previous container — nothing to save
  }
  if (!tail.out && !tail.err) return null
  const file = prevLogPath(dirs)
  try {
    writeFileSync(file, [
      `==== ${name} · captured ${new Date().toISOString()}, before recreate ====`,
      '---- stdout ----',
      tail.out,
      '---- stderr ----',
      tail.err,
      '',
    ].join('\n'), { mode: 0o600 })
  } catch {
    return null
  }
  // The mode above only applies when writeFileSync creates the file, so a
  // log written before this existed keeps its old bits without the chmod.
  // App output routinely carries secrets, and APPS_DIR is world-readable
  // under a default umask.
  try { chmodSync(file, 0o600) } catch { /* not a thing on Windows */ }
  onLine(`previous container logs saved to ${PREV_LOG_FILE}`)
  return file
}
