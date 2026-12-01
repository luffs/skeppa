import { rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { resolveShell, scriptEnvBase } from '../lib/shell.js'
import { projectDefaults, getProjectInfo, getRecentDeployments } from '../live/state.js'
import { projectDirs, syncEnvFiles, writeEcosystem, runtimeEnv, decryptedEnv, prepareBuildEnv } from './envfiles.js'
import { syncRepo } from './git.js'
import { stagePublish, unpublishStatic } from './publish.js'
import { usesSlots, buildDirs, swapSlots, dropNextSlot, seedNextSlot, retirePreviousBuild } from './slots.js'
import { waitUntilUp } from './healthcheck.js'
import { runScriptInContainer } from './sandbox.js'
import * as realPm2 from './pm2.js'
import { createContainerClient } from '../containers/client.js'
import { appContainerName, recreateAppContainer, restorePreviousContainer, dropPreviousContainer } from '../containers/runtime.js'
import { isReservedPm2Name } from '../lib/runtime.js'
import { projectHosts } from '../lib/hosts.js'
import { renameSlug } from './rename.js'

// Hold a project's queue while clone() runs git, or renameSlug() moves the
// berth (a deployment id otherwise).
const CLONING = 'clone'
const RENAMING = 'rename'

export class DeployError extends Error {
  constructor(message, exitCode = null) {
    super(message)
    this.exitCode = exitCode
  }
}

// Collects log lines for one deployment: pushes each line into the
// deployment's live store immediately (live/stores.js), batches DB writes
// (one UPDATE per second, not per line).
class LogCollector {
  constructor(db, logs, deploymentId) {
    this.db = db
    this.logs = logs
    this.deploymentId = deploymentId
    this.text = ''
    this.pending = ''
    this.timer = null
    this.line = this.line.bind(this)
    this.logs.openLog(deploymentId)
  }

  line(line) {
    const l = String(line)
    this.text += l + '\n'
    this.pending += l + '\n'
    this.logs.appendLog(this.deploymentId, l)
    if (!this.timer) this.timer = setTimeout(() => this.flush(), 1000)
  }

  flush() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (!this.pending) return
    this.db.query('UPDATE deployments SET log = log || ? WHERE id = ?').run(this.pending, this.deploymentId)
    this.pending = ''
  }
}

export async function readLines(stream, onLine) {
  const decoder = new TextDecoder()
  let buf = ''
  for await (const chunk of stream) {
    buf += decoder.decode(chunk, { stream: true })
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      onLine(buf.slice(0, i).replace(/\r$/, ''))
      buf = buf.slice(i + 1)
    }
  }
  buf += decoder.decode()
  if (buf) onLine(buf)
}

// On server start, deployments interrupted by a crash/restart can never finish.
export function recoverInterrupted(db) {
  const { changes } = db.query(
    `UPDATE deployments SET status = 'failed', finished_at = ?,
       log = log || 'deploy interrupted by panel restart' || char(10)
     WHERE status IN ('queued', 'running')`
  ).run(new Date().toISOString())
  return changes
}

// Sequential queue per project, parallel across projects. While one deploy
// runs, at most one more waits; a newer enqueue replaces the waiting one
// (which is marked cancelled).
export class DeployRunner {
  constructor({ db, config, liveState, logs, github, execute, containerClient = null, notify = null, poller = null, applyProxy = null, pm2 = realPm2 }) {
    this.db = db
    this.config = config
    this.liveState = liveState
    this.logs = logs // live/stores.js: openLog / appendLog / closeLog
    this.github = github
    this.notify = notify ?? (() => {}) // fire-and-forget; never awaited
    this.containerClient = containerClient // test injection; null = real engine
    this.poller = poller // told when a deploy changed the apps dir
    this.applyProxy = applyProxy // reloads the harbor gate when a deploy changes what it should serve
    this.pm2 = pm2 // test injection; the real CLI wrapper otherwise
    this.queues = new Map() // projectId -> { runningId, queuedId }
    this.activeLogs = new Map() // deploymentId -> LogCollector
    this._execute = execute || ((project, deploymentId, log) => this._deploy(project, deploymentId, log))
  }

  getActiveLog(deploymentId) {
    return this.activeLogs.get(deploymentId)?.text ?? null
  }

  enqueue(projectId, { trigger, commitSha = null, commitMessage = null }) {
    const project = this.db.query('SELECT * FROM projects WHERE id = ?').get(projectId)
    if (!project) throw new Error(`project ${projectId} not found`)

    const { lastInsertRowid } = this.db.query(
      `INSERT INTO deployments (project_id, status, "trigger", commit_sha, commit_message)
       VALUES (?, 'queued', ?, ?, ?)`
    ).run(project.id, trigger, commitSha, commitMessage)
    const deploymentId = Number(lastInsertRowid)

    let q = this.queues.get(project.id)
    if (!q) this.queues.set(project.id, (q = { runningId: null, queuedId: null }))

    if (q.runningId != null) {
      if (q.queuedId != null) this._cancel(q.queuedId)
      q.queuedId = deploymentId
    } else {
      q.runningId = deploymentId
      queueMicrotask(() => this._run(project.id, deploymentId))
    }
    this._refreshRecent(project.id)
    return deploymentId
  }

  _cancel(deploymentId) {
    this.db.query(
      `UPDATE deployments SET status = 'cancelled', finished_at = ? WHERE id = ?`
    ).run(new Date().toISOString(), deploymentId)
  }

  _live(projectId) {
    let live = this.liveState.projects[projectId]
    if (!live) {
      this.liveState.projects[projectId] = projectDefaults(null, getProjectInfo(this.db, projectId))
      live = this.liveState.projects[projectId]
    }
    return live
  }

  // Re-reads the tail of the history after every status change. Cheap (an
  // indexed 5-row query) and impossible to drift, unlike patching the array
  // in place; lazy-watch turns it into a diff only when something differs.
  _refreshRecent(projectId) {
    this._live(projectId).recentDeployments = getRecentDeployments(this.db, projectId)
  }

  async _run(projectId, deploymentId) {
    const log = new LogCollector(this.db, this.logs, deploymentId)
    this.activeLogs.set(deploymentId, log)
    const startedAt = new Date().toISOString()
    this.db.query(`UPDATE deployments SET status = 'running', started_at = ? WHERE id = ?`)
      .run(startedAt, deploymentId)
    this._live(projectId).currentDeployment = { id: deploymentId, status: 'running', startedAt }
    this._refreshRecent(projectId)

    let status = 'success'
    let exitCode = 0
    try {
      const project = this.db.query(
        `SELECT p.*, u.role AS owner_role, u.handle AS owner_handle
         FROM projects p LEFT JOIN users u ON u.id = p.owner_id WHERE p.id = ?`
      ).get(projectId)
      if (!project) throw new DeployError('project was deleted')
      // The deploy script is arbitrary shell. For the admin that is the
      // product; for a tenant it must never touch the host — no host
      // process (a container, or a static site with no process at all)
      // and the podman build sandbox are hard requirements, enforced here
      // so no route or UI gap can reopen them.
      if (project.owner_role === 'tenant') {
        if (!['container', 'static'].includes(project.runtime)) throw new DeployError('tenant projects run in a container or as a static site')
        if (this.config.sandbox !== 'podman') {
          throw new DeployError('tenant deploys require the podman build sandbox — the admin must set SKEPPA_SANDBOX=podman')
        }
      }
      await this._execute(project, deploymentId, log)
      log.line('✔ deploy finished')
    } catch (err) {
      status = 'failed'
      exitCode = err instanceof DeployError && err.exitCode != null ? err.exitCode : 1
      log.line(`✖ ${err.message}`)
    }

    const finishedAt = new Date().toISOString()
    log.flush()
    this.activeLogs.delete(deploymentId)
    this.logs.closeLog(deploymentId)
    this.db.query(
      `UPDATE deployments SET status = ?, exit_code = ?, finished_at = ? WHERE id = ?`
    ).run(status, exitCode, finishedAt, deploymentId)

    const row = this.db.query('SELECT commit_sha, commit_message FROM deployments WHERE id = ?').get(deploymentId)
    {
      const p = this.db.query('SELECT name FROM projects WHERE id = ?').get(projectId)
      const name = p?.name ?? 'a deleted project'
      const sha = row?.commit_sha ? ` @ ${row.commit_sha.slice(0, 7)}` : ''
      if (status === 'failed') {
        this.notify('deploy_failed', `✖ Deploy of ${name}${sha} failed (exit ${exitCode})`, { projectId })
      } else {
        const subject = (row?.commit_message ?? '').split('\n')[0].trim()
        const said = subject ? ` — ${subject.length > 80 ? `${subject.slice(0, 79)}…` : subject}` : ''
        this.notify('deploy_success', `✔ Deployed ${name}${sha}${said}`, { projectId })
      }
    }
    const live = this._live(projectId)
    live.currentDeployment = null
    live.lastDeployment = { id: deploymentId, status, finishedAt, commitSha: row?.commit_sha ?? null }
    if (status === 'success' && row?.commit_sha) live.deployedSha = row.commit_sha
    this._refreshRecent(projectId)
    // Success or not, the checkout and whatever the script built are on
    // disk now — the apps-dir gauge is stale either way.
    this.poller?.diskChanged()
    // A successful deploy reloaded (pm2) or recreated (container) the
    // process — its counter moving now is the deploy, not a crash. A
    // failed one usually never reached that step, so its history keeps.
    if (status === 'success') this.poller?.expectRestart(projectId)

    this._next(projectId)
  }

  // The project's queue is free again: the deploy that waited, if any, sets out.
  _next(projectId) {
    const q = this.queues.get(projectId)
    if (!q) return
    q.runningId = null
    if (q.queuedId != null) {
      const next = q.queuedId
      q.queuedId = null
      q.runningId = next
      queueMicrotask(() => this._run(projectId, next))
    }
  }

  // A checkout without a voyage: clone (or fetch and reset) the source, so
  // it can be read under Freight before anything is deployed — the same
  // syncRepo a deploy runs, and nothing after it: no script, no ENV, no
  // process, no deployments row. It holds the project's queue while git
  // works, so a deploy never shares the directory with it; one asked for
  // meanwhile waits its turn and sets out when the checkout is done. Refused
  // while a deploy is under way, which checks the code out itself.
  async clone(projectId) {
    const project = this.db.query('SELECT * FROM projects WHERE id = ?').get(projectId)
    if (!project) throw new Error(`project ${projectId} not found`)
    // What runs is mounted from source/: a deployed container (or static)
    // project only ever gets new code there through a build that worked.
    if (usesSlots(project) && project.deployed_runtime) {
      throw new DeployError('already deployed — Freight shows what runs; deploy to bring in newer code')
    }
    return this._hold(project.id, CLONING, 'a deploy is under way — it checks the code out itself', async () => {
      const token = project.git_url ? null : await this.github.getInstallationToken(project.repo_full_name)
      const before = this._recordedHead(project.id)
      const head = await syncRepo({
        dir: projectDirs(this.config, project).source,
        repoFullName: project.repo_full_name,
        gitUrl: project.git_url || null,
        branch: project.branch,
        token,
      })
      this._live(project.id).checkedOut = true
      this._noteHead(project.id, before, head)
      this.poller?.diskChanged()
      return head
    })
  }

  // A new slug moves the berth (deploy/rename.js) — the directory a deploy
  // works in and the container it recreates — so it holds the queue the way
  // a clone does: refused while a deploy is under way, and a deploy asked
  // for meanwhile waits and then sets out from the new place.
  async renameSlug(projectId, slug, { engine }) {
    const project = this.db.query(
      `SELECT p.*, u.role AS owner_role, u.handle AS owner_handle
       FROM projects p LEFT JOIN users u ON u.id = p.owner_id WHERE p.id = ?`
    ).get(projectId)
    if (!project) throw new Error(`project ${projectId} not found`)
    return this._hold(project.id, RENAMING, 'a deploy is under way — wait for it to finish', async () => {
      const result = await renameSlug({ db: this.db, config: this.config, project, slug, engine, pm2: this.pm2 })
      const live = this._live(project.id)
      live.info = getProjectInfo(this.db, project.id)
      // The process was taken down and brought back on purpose.
      this.poller?.expectRestart(project.id)
      return result
    })
  }

  // The branch head as last recorded (a push, Check remote, or a sync).
  _recordedHead(projectId) {
    return this.db.query('SELECT head_sha FROM projects WHERE id = ?').get(projectId)?.head_sha ?? null
  }

  // A sync of the branch fetched its head, so that is the head now: a deploy
  // or clone of a branch the pushes never reached here (no webhook, a git
  // URL, an agent whose master did not forward it) would otherwise leave the
  // old head recorded and the project reading "commits ahead" until Check
  // remote. Unless the head moved while git ran — a push came in meanwhile,
  // and whatever it said is newer than anything the fetch can claim.
  _noteHead(projectId, before, { sha, message, committedAt }) {
    if (!sha || this._recordedHead(projectId) !== before || before === sha) return
    const pushedAt = committedAt || new Date().toISOString()
    this.db.query('UPDATE projects SET head_sha = ?, head_message = ?, head_pushed_at = ? WHERE id = ?')
      .run(sha, message ?? '', pushedAt, projectId)
    this._live(projectId).headCommit = { sha, message: message ?? '', pushedAt }
  }

  // Runs `fn` with the project's queue held by `marker` instead of a
  // deployment; DeployError(busy) when something already holds it.
  async _hold(projectId, marker, busy, fn) {
    let q = this.queues.get(projectId)
    if (!q) this.queues.set(projectId, (q = { runningId: null, queuedId: null }))
    if (q.runningId != null) throw new DeployError(busy)
    q.runningId = marker
    try {
      return await fn()
    } finally {
      this._next(projectId)
    }
  }

  // The real pipeline: token -> git -> .env -> deploy script -> start.
  // A container or static project builds in its second place (slots.js) and
  // is swapped in only once that worked; a pm2 project builds in place.
  async _deploy(project, deploymentId, log) {
    const dirs = projectDirs(this.config, project)
    const slotted = usesSlots(project)
    const build = slotted ? buildDirs(dirs, project) : dirs
    if (!slotted) dropNextSlot(dirs)

    let token = null
    if (!project.git_url) {
      log.line('▸ fetching GitHub installation token')
      token = await this.github.getInstallationToken(project.repo_full_name)
    }

    // Not from a pm2 process's directory (a switch to a container): a host
    // process may be writing in it while it is read.
    if (slotted && project.deployed_runtime !== 'pm2') await this._seedBuild(dirs, log)

    // A redeploy goes back to the commit it was asked for, not the branch head.
    const pinned = this.db.query(
      `SELECT commit_sha FROM deployments WHERE id = ? AND "trigger" = 'redeploy'`
    ).get(deploymentId)?.commit_sha ?? null
    log.line(`▸ syncing ${project.git_url || project.repo_full_name} @ ${project.branch}${slotted ? ' — beside what runs, which is not touched until the build works' : ''}`)
    if (pinned) log.line(`▸ redeploying an earlier commit, ${pinned.slice(0, 7)} — the branch head stays undeployed`)
    const before = this._recordedHead(project.id)
    const { sha, message, committedAt } = await syncRepo({
      sha: pinned,
      dir: build.source,
      repoFullName: project.repo_full_name,
      gitUrl: project.git_url || null,
      branch: project.branch,
      token,
      onLine: log.line,
    })
    log.line(`▸ checked out ${sha.slice(0, 7)} — ${message}`)
    if (!slotted) this._live(project.id).checkedOut = true
    if (!pinned) this._noteHead(project.id, before, { sha, message, committedAt })
    this.db.query('UPDATE deployments SET commit_sha = ?, commit_message = COALESCE(commit_message, ?) WHERE id = ?')
      .run(sha, message, deploymentId)
    // The sha is what the log entry shows for a running deploy.
    this._refreshRecent(project.id)

    // With build access off, ENV reaches only the runtime: nothing in the
    // script's environment, no .env in the working tree until it is done.
    const buildAccess = Boolean(project.build_env)
    const envVars = buildAccess
      ? syncEnvFiles(this.db, this.config, project, build)
      : decryptedEnv(this.db, this.config, project.id)
    if (buildAccess) {
      log.line(project.write_env_file
        ? `▸ wrote .env (${Object.keys(envVars).length} vars)`
        : `▸ loaded ${Object.keys(envVars).length} ENV vars (injected in memory, no .env written)`)
    } else {
      log.line(`▸ ${Object.keys(envVars).length} ENV vars withheld from the deploy script (build access is off)`)
    }

    if (project.deploy_script?.trim()) {
      log.line(this.config.sandbox === 'podman'
        ? '▸ running deploy script (podman sandbox)'
        : '▸ running deploy script')
      await this._runScript(project, build, prepareBuildEnv(this.config, project, envVars, build), log)
    } else {
      log.line('▸ no deploy script configured, skipping')
    }
    // .env (if that toggle is on) is written now, for the runtime only.
    if (!buildAccess) syncEnvFiles(this.db, this.config, project, build)

    if (project.runtime === 'static') {
      // Published from the build; then the build becomes what Freight shows.
      // A publish that fails leaves the site and source/ as they were.
      this._publish(project, build, log)
      this._swapIn(project, dirs, log)
    } else if (project.start_command?.trim() && project.runtime === 'container') {
      await this._startContainer(project, dirs, build, envVars, log)
    } else if (project.start_command?.trim()) {
      // Published before the app is touched: a build that did not produce
      // the directory fails here, with the running app and its files as
      // they were. The gate serves the new files at once; the app follows.
      if (project.gate_files) this._publish(project, build, log)
      const appEnv = runtimeEnv(project, envVars)
      await this._removeStaleContainer(project.slug)
      // Null for the self project — which also scrubs any stale generated
      // spec, so panel restarts fall back to a plain `pm2 restart`.
      const ecosystemPath = writeEcosystem(this.config, project)
      if (project.pm2_name === this.config.selfPm2Name) {
        log.line('▸ self-deploy detected: pm2 reload will run detached after this deploy finalizes')
        // The deployed checkout's own ecosystem file: cwd resolves to the
        // new source dir, and the spec shape matches the one the installer
        // started the panel with — one definition, never a reload-merge.
        setTimeout(() => this.pm2.startOrReloadDetached(join(dirs.source, 'ecosystem.config.cjs'), appEnv), 1500)
      } else {
        log.line(`▸ pm2 startOrReload ${project.pm2_name}`)
        await this.pm2.startOrReload(ecosystemPath, appEnv)
      }
      // A deploy that (re)started the app means it should start at boot too.
      this.db.query('UPDATE projects SET auto_start = 1 WHERE id = ?').run(project.id)
    } else {
      // Build-only: nothing runs, so nothing to wait for.
      if (project.gate_files) this._publish(project, build, log)
      if (slotted) this._swapIn(project, dirs, log)
      log.line('▸ no start command configured, skipping start')
    }
    await this._settle(project, dirs, log)
    if (slotted) await this._retirePreviousBuild(dirs, log)
  }

  // The build starts from a copy of what runs (slots.js), so whatever the
  // last build left in the tree — installed packages, its own cache — is
  // there for this one. Never a reason to fail: without the copy the deploy
  // clones afresh and builds everything.
  async _seedBuild(dirs, log) {
    try {
      const seeded = await seedNextSlot(dirs, {
        timeoutMs: this.config.deployTimeoutMs,
        onStart: ({ synced }) => log.line(synced
          ? '▸ bringing the kept previous build up to date with what runs, to build on'
          : '▸ copying what runs, to build on — a whole copy, which can take a while'),
      })
      if (seeded) log.line(`▸ building on a copy of what runs (${seeded.synced ? 'brought up to date' : 'copied'} in ${(seeded.ms / 1000).toFixed(1)} s)`)
    } catch (err) {
      log.line(`⚠ could not copy what runs to build on (${err.message}) — building from a fresh clone`)
    }
  }

  // The new version is in and nothing goes back to the build it replaced
  // any more (slots.js): kept for the next deploy's copy to be made out of
  // where the server has rsync, removed where it has not. A deploy that
  // worked stays one that worked.
  async _retirePreviousBuild(dirs, log) {
    try {
      await retirePreviousBuild(dirs)
    } catch (err) {
      log.line(`⚠ could not put the previous build away (${err.message}) — the next deploy tries again`)
    }
  }

  // The build becomes source/ (slots.js) — what runs from now on, and what
  // Freight shows. Returns whether there was one before it.
  _swapIn(project, dirs, log) {
    const hadPrevious = swapSlots(dirs)
    this._live(project.id).checkedOut = true
    if (hadPrevious) log.line('▸ the previous build is kept beside it until this one is in')
    return hadPrevious
  }

  // A container app: its build is swapped in and a container started on it,
  // the old container kept aside (stopped, renamed) rather than removed.
  // Only once the new one answers are its gate files swapped in too — the
  // new pages and the new app go live together — and the old container
  // dropped. Anything failing after the swap — the image, the create, the
  // start check, the gate files — puts it all back: the previous build into
  // source/, and the previous container, with its own spec and ENV, started
  // again as it was (_putBack). The deploy fails either way.
  async _startContainer(project, dirs, build, envVars, log) {
    const staged = project.gate_files ? this._stagePublish(project, build, log) : null
    const appEnv = runtimeEnv(project, envVars)
    const engine = this.containerClient ?? createContainerClient({ socketPath: this.config.containerSocket })
    const name = appContainerName(project.slug)
    let swapped = false
    let hadPrevious = false
    try {
      // A pm2 process from before a pm2 → container switch still holds the
      // port this container is about to publish.
      rmSync(dirs.ecosystem, { force: true })
      if (project.deployed_runtime === 'pm2') await this._removeLeftoverPm2(project)
      hadPrevious = this._swapIn(project, dirs, log)
      swapped = true
      log.line(`▸ recreating container ${name}`)
      try {
        await recreateAppContainer({
          config: this.config, project, dirs, env: appEnv,
          onLine: log.line, client: engine, db: this.db, keepPrevious: true,
        })
      } catch (err) {
        log.line(`✖ could not start the new version: ${err.message}`)
        await this._putBack(project, dirs, engine, name, hadPrevious, log, { ran: false })
        throw new DeployError(`could not start the new version — ${err.message}`)
      }
      // A deploy that (re)started the app means it should start at boot too.
      this.db.query('UPDATE projects SET auto_start = 1 WHERE id = ?').run(project.id)
      const timeout = project.start_timeout || 30
      log.line(project.port
        ? `▸ waiting for the app to answer on port ${project.port} (up to ${timeout} s)`
        : '▸ checking that the app keeps running')
      const health = await waitUntilUp({ engine, name, port: project.port, timeoutMs: timeout * 1000 })
      if (!health.up) {
        log.line(`✖ the new version did not come up: ${health.reason}`)
        await this._tailInto(engine, name, log)
        const back = await this._putBack(project, dirs, engine, name, hadPrevious, log, { ran: true })
        throw new DeployError(`the new version did not come up — ${health.reason}${back ? '; the previous version runs again' : ''}`)
      }
      log.line('▸ the app is up')
      if (staged) {
        try {
          this._commitPublish(project, staged, log)
        } catch (err) {
          log.line(`✖ ${err.message}`)
          await this._putBack(project, dirs, engine, name, hadPrevious, log, { ran: true })
          throw new DeployError(`${err.message} — the previous version runs again`)
        }
      }
    } catch (err) {
      staged?.discard()
      if (swapped) this.poller?.expectRestart(project.id) // a restart of ours, not a crash
      throw err
    }
    await dropPreviousContainer(engine, name)
  }

  // After a failure past the swap: the previous build back into source/, and
  // the container kept aside started again in place of the new one. Without
  // one kept (the first container deploy) the files still go back, and what
  // still runs — if anything — runs on as it was. Returns whether the
  // previous version runs again.
  async _putBack(project, dirs, engine, name, hadPrevious, log, { ran }) {
    if (!hadPrevious) {
      log.line('▸ nothing ran before this deploy — nothing to go back to')
      return false
    }
    log.line('▸ rolling back: the previous build and its container')
    let back = false
    try {
      swapSlots(dirs)
      back = await restorePreviousContainer(engine, name)
      if (back) log.line('▸ the previous version runs again')
      else if ((await engine.inspectContainer(name))?.State?.Running) log.line('▸ the previous version was never stopped and runs on')
      else log.line('⚠ no container was kept to go back to — start the app again once it is fixed')
    } catch (err) {
      log.line(`✖ could not start the previous version either: ${err.message}`)
    }
    if (ran) log.line('⚠ only the app went back — what the new version changed elsewhere (a database migration, files in /data) stays as it left it')
    return back
  }

  // The last lines the container wrote, into the deploy log.
  async _tailInto(engine, name, log) {
    try {
      const { out = '', err = '' } = (await engine.tailLogs(name, 20)) ?? {}
      const lines = [...out.split('\n'), ...err.split('\n')].filter(Boolean)
      if (lines.length) {
        log.line('▸ its last output:')
        for (const line of lines) log.line(`│ ${line}`)
      }
    } catch {
      // no logs to show
    }
  }

  // The new thing is ready — published, or started. Record that it is what
  // the project now runs as, move the harbor gate's route to it, and only
  // then clear away what served the project before. In that order a switch
  // between an app and a static site has no gap, and anything failing on
  // the way leaves the previous site exactly where it was.
  async _settle(project, dirs, log) {
    const was = project.deployed_runtime || ''
    const now = project.runtime
    if (was !== now) {
      const record = runtime => {
        this.db.query('UPDATE projects SET deployed_runtime = ? WHERE id = ?').run(runtime, project.id)
        const live = this.liveState.projects[project.id]
        if (live?.info) live.info.deployed_runtime = runtime
      }
      record(now)
      // Files or a port: the route only changes kind when static is involved.
      const switched = Boolean(was) && (was === 'static') !== (now === 'static')
      if (this.applyProxy) {
        try {
          await this.applyProxy()
          if (switched) log.line(`▸ harbor gate now serves ${now === 'static' ? 'the published files' : 'the app'}`)
        } catch (err) {
          if (switched) {
            record(was)
            throw new DeployError(`the harbor gate did not take the new route (${err.message}) — the previous site is still being served`)
          }
          log.line(`⚠ harbor gate reload failed: ${err.message} — see Rigging → Harbor gate`)
        }
      }
    }
    if (now === 'static') {
      // What ran before would keep running (and keep its port) with nothing
      // pointing at it.
      rmSync(dirs.ecosystem, { force: true })
      if (was === 'pm2') await this._removeLeftoverPm2(project)
      if (was !== 'static') await this._removeStaleContainer(project.slug)
    } else if (!project.gate_files) {
      unpublishStatic(dirs.public) // left over from a static era, or from serving the app's files
    }
  }

  // Removes the pm2 process a project ran as before it left the pm2 runtime.
  // Callers only get here when the last successful deploy was a pm2 one; the
  // name check is the second lock — the panel's own process and the harbor
  // gate are never deleted on the strength of a project's pm2 name.
  async _removeLeftoverPm2(project) {
    if (isReservedPm2Name(this.config, project.pm2_name)) return
    await this.pm2.deleteProcess(project.pm2_name)
  }

  // What the build produced is copied into a panel-owned snapshot, which is
  // what the harbor gate serves — the whole site for the static runtime,
  // the files in front of the app with gate_files. See publish.js for why it
  // is never the working tree itself.
  _publish(project, dirs, log) {
    this._commitPublish(project, this._stagePublish(project, dirs, log), log)
  }

  // The copy, with what was left out; nothing the gate serves changes yet.
  _stagePublish(project, dirs, log) {
    const site = project.runtime === 'static'
    log.line(site
      ? `▸ publishing ${project.publish_dir || '.'}`
      : `▸ publishing ${project.publish_dir || '.'} — the harbor gate answers with these files, the app with the rest`)
    let staged
    try {
      staged = stagePublish({ workDir: dirs.work, publishDir: project.publish_dir, target: dirs.public })
    } catch (err) {
      throw new DeployError(err.message)
    }
    if (staged.symlinks) log.line(`▸ left out ${staged.symlinks} symlink${staged.symlinks === 1 ? '' : 's'} — links are never published`)
    if (staged.hidden) log.line(`▸ left out ${staged.hidden} dot-file${staged.hidden === 1 ? '' : 's'}/director${staged.hidden === 1 ? 'y' : 'ies'}`)
    return staged
  }

  // The swap: from here the gate serves the new files.
  _commitPublish(project, staged, log) {
    const site = project.runtime === 'static'
    let result
    try {
      result = staged.commit()
    } catch (err) {
      throw new DeployError(err.message)
    }
    const kb = Math.max(1, Math.round(result.bytes / 1024))
    log.line(`▸ published ${result.files} file${result.files === 1 ? '' : 's'} (${kb} kB)`)
    if (result.carried) log.line(`▸ kept ${result.carried} hashed asset${result.carried === 1 ? '' : 's'} of the previous build, for pages that are still open`)
    if (site && !result.hasIndex && !project.host_dir) log.line('⚠ no index.html at the top of the published directory — the site root will be a 404')
    if (!project.subdomain) log.line(`⚠ no subdomain set — ${site ? 'the site is published' : 'the files are published'} but not reachable until it has one (Rigging)`)
    // A name that reads a folder the build did not make answers with nothing
    // of its own (the app, or a 404 for a site) — worth a line in the log.
    for (const dir of new Set([...projectHosts(project).map(h => h.dir), project.shared_dir ?? ''])) {
      if (dir && !existsSync(join(this.config.appsDir, project.slug, 'public', dir))) {
        log.line(`⚠ no ${dir}/ in the published files — what Rigging routes there has nothing to read`)
      }
    }
  }

  // A container left behind after a container → pm2 runtime switch would keep
  // the published port. Best-effort: no engine configured means nothing to do.
  async _removeStaleContainer(slug) {
    if (!this.config.containerSocket) return
    try {
      const engine = this.containerClient ?? createContainerClient({ socketPath: this.config.containerSocket })
      await engine.removeContainer(appContainerName(slug))
    } catch {
      // engine unreachable — there is no container to remove then
    }
  }

  async _runScript(project, dirs, envVars, log) {
    if (this.config.sandbox === 'podman') {
      const { exitCode, timedOut } = await runScriptInContainer({
        config: this.config,
        project,
        dirs,
        script: project.deploy_script,
        envVars,
        onLine: log.line,
        timeoutMs: this.config.deployTimeoutMs,
        client: this.containerClient,
        db: this.db,
      })
      if (timedOut) throw new DeployError(`deploy script timed out after ${this.config.deployTimeoutMs} ms`, exitCode)
      if (exitCode !== 0) throw new DeployError(`deploy script exited with code ${exitCode}`, exitCode)
      return
    }

    // Host mode: minimal environment — the project's vars plus what a shell
    // needs. The panel's own environment (MASTER_KEY!) must not leak in.
    const env = { ...scriptEnvBase(), ...envVars }
    const proc = Bun.spawn([...resolveShell(), project.deploy_script], { cwd: dirs.work, env, stdout: 'pipe', stderr: 'pipe' })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      proc.kill(9)
    }, this.config.deployTimeoutMs)
    try {
      await Promise.all([readLines(proc.stdout, log.line), readLines(proc.stderr, log.line)])
      const exitCode = await proc.exited
      if (timedOut) throw new DeployError(`deploy script timed out after ${this.config.deployTimeoutMs} ms`, exitCode)
      if (exitCode !== 0) throw new DeployError(`deploy script exited with code ${exitCode}`, exitCode)
    } finally {
      clearTimeout(timer)
    }
  }
}
