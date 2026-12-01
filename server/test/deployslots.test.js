import { test, expect, afterAll } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, renameSync, existsSync, cpSync, utimesSync, linkSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { migrate } from '../src/db/migrate.js'
import { createLiveState, projectDefaults, getProjectInfo } from '../src/live/state.js'
import { DeployRunner } from '../src/deploy/runner.js'
import { projectDirs } from '../src/deploy/envfiles.js'
import { swapSlots, nextSlot, previousSlot, seedNextSlot, retirePreviousBuild, syncTool } from '../src/deploy/slots.js'
import { waitUntilUp } from '../src/deploy/healthcheck.js'

// A container app builds beside what runs (deploy/slots.js) and is swapped
// in only once the build worked; a new version that never comes up is
// swapped back out and the previous one started again. Real git and real
// files; the container engine is a fake whose container "crashes" when the
// code it was created on says so, and "answers" through a real server on
// the project's port otherwise.

const migrationsDir = fileURLToPath(new URL('../src/db/migrations', import.meta.url))
const NO_LOGS = { openLog() {}, appendLog() {}, closeLog() {} }
const app = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('up') })
afterAll(() => app.stop(true))

function gitRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'skeppa-slots-repo-'))
  const git = (...args) => {
    const res = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: dir })
    if (res.exitCode !== 0) throw new Error(`git ${args[0]}: ${res.stderr.toString()}`)
    return res.stdout.toString().trim()
  }
  const write = tree => {
    for (const [path, content] of Object.entries(tree)) {
      if (content === null) { rmSync(join(dir, path), { recursive: true, force: true }); continue }
      mkdirSync(join(dir, path, '..'), { recursive: true })
      writeFileSync(join(dir, path), content)
    }
  }
  git('init', '-q', '-b', 'main')
  write(files)
  git('add', '-A')
  git('commit', '-q', '-m', 'first')
  return {
    dir,
    commit(tree, message) { write(tree); git('add', '-A'); git('commit', '-q', '-m', message); return git('rev-parse', 'HEAD') },
    head: () => git('rev-parse', 'HEAD'),
  }
}

// Containers by name; what one "is" is the app.txt it was created on, read
// at create time. `fail` makes the next step of that name throw.
function fakeEngine(dirs) {
  const calls = []
  const boxes = new Map() // name -> { app, running }
  const fail = {}
  const step = (what, arg) => {
    calls.push([what, arg])
    if (fail[what]) { const err = new Error(`${what} failed`); delete fail[what]; throw err }
  }
  return {
    calls, boxes, fail,
    async hasImage() { step('hasImage'); return true },
    async stopContainer(name) { step('stop', name); const b = boxes.get(name); if (b) b.running = false },
    async removeContainer(name) { calls.push(['remove', name]); boxes.delete(name) },
    async renameContainer(name, to) {
      step('rename', `${name}→${to}`)
      const b = boxes.get(name)
      if (!b) { const err = new Error('no such container'); err.status = 404; throw err }
      boxes.delete(name); boxes.set(to, b)
    },
    async createContainer(name) {
      step('create', name)
      boxes.set(name, { app: readFileSync(join(dirs.source, 'app.txt'), 'utf8').trim(), running: false })
      return name
    },
    async startContainer(name) {
      const b = boxes.get(name)
      calls.push(['start', b?.app])
      if (b) b.running = b.app !== 'crash'
    },
    async inspectContainer(name) {
      const b = boxes.get(name)
      if (!b) return null
      return b.running ? { State: { Running: true }, RestartCount: 0 } : { State: { Running: false, ExitCode: 1 }, RestartCount: 0 }
    },
    async tailLogs(name) { return { out: boxes.get(name)?.app === 'crash' ? 'Error: cannot read the database' : '', err: '' } },
    running: () => [...boxes.entries()].filter(([, b]) => b.running).map(([n, b]) => `${n}:${b.app}`),
  }
}

function setup(files, { gateFiles = false, script = 'test ! -f broken-build' } = {}) {
  const db = new Database(':memory:')
  migrate(db, migrationsDir)
  db.query("INSERT INTO users (username, password_hash, role) VALUES ('cap', 'x', 'admin')").run()
  const config = {
    appsDir: mkdtempSync(join(tmpdir(), 'skeppa-slots-')),
    masterKey: 'a'.repeat(64), selfPm2Name: 'skeppa', sandbox: 'host', deployTimeoutMs: 20_000,
    containerSocket: '/sock', buildImage: 'docker.io/oven/bun:1',
  }
  const repo = gitRepo(files)
  db.query(`INSERT INTO projects (slug, name, owner_id, repo_full_name, git_url, branch, pm2_name, runtime, start_command, subdomain, port, deploy_script, gate_files, publish_dir, start_timeout)
            VALUES ('shop', 'Shop', 1, '', ?, 'main', 'shop', 'container', 'bun server.js', 'shop', ?, ?, ?, 'dist', 5)`)
    .run(repo.dir, app.port, script, gateFiles ? 1 : 0)
  const liveState = createLiveState()
  liveState.projects[1] = projectDefaults(null, getProjectInfo(db, 1))
  const dirs = projectDirs(config, { slug: 'shop' })
  const engine = fakeEngine(dirs)
  const runner = new DeployRunner({ db, config, liveState, logs: NO_LOGS, github: null, containerClient: engine, pm2: { deleteProcess: async () => {} }, applyProxy: async () => {} })
  const deploy = async () => {
    const id = runner.enqueue(1, { trigger: 'manual' })
    for (let i = 0; i < 600; i++) {
      const row = db.query('SELECT status, log, commit_sha FROM deployments WHERE id = ?').get(id)
      if (row.status === 'success' || row.status === 'failed') return row
      await new Promise(r => setTimeout(r, 20))
    }
    throw new Error('deploy did not finish')
  }
  const live = () => readFileSync(join(dirs.source, 'app.txt'), 'utf8').trim()
  return { db, repo, dirs, engine, deploy, live, liveState, runner }
}

test('a container app builds beside what runs, and only a build that worked is swapped in', async () => {
  const { repo, dirs, engine, deploy, live, liveState } = setup({ 'app.txt': 'v1' })

  const first = await deploy()
  expect(first.status).toBe('success')
  expect(first.log).toContain('beside what runs, which is not touched until the build works')
  expect(first.log).toContain(`▸ waiting for the app to answer on port ${app.port} (up to 5 s)`)
  expect(first.log).toContain('▸ the app is up')
  expect(live()).toBe('v1')
  expect(existsSync(nextSlot(dirs))).toBe(false) // nothing before it to keep
  expect(liveState.projects[1].checkedOut).toBe(true)

  repo.commit({ 'app.txt': 'v2' }, 'v2')
  const second = await deploy()
  expect(second.status).toBe('success')
  expect(second.log).toContain('▸ the previous build is kept beside it until this one is in')
  expect(live()).toBe('v2')
  // between deploys: what runs, and — where the server has rsync — the build it replaced
  expect(readdirSync(join(dirs.source, '..')).sort()).toEqual(syncTool() ? ['shared', 'source', 'source.prev'] : ['shared', 'source'])

  // the build fails: what runs, and its files, are as they were — not even restarted
  engine.calls.length = 0
  repo.commit({ 'app.txt': 'v3', 'broken-build': 'x' }, 'v3, does not build')
  const third = await deploy()
  expect(third.status).toBe('failed')
  expect(live()).toBe('v2')
  expect(engine.calls).toEqual([])
  expect(engine.running()).toEqual(['skeppa-app-shop:v2'])
  expect(engine.boxes.has('skeppa-app-shop-previous')).toBe(false) // dropped once v2 was up
}, 30_000)

test('a build starts from what the last one left, and a retry from what the failed one got done', async () => {
  // built.txt is the build's own: untracked, one line more per build that saw it
  const { repo, dirs, deploy } = setup({ 'app.txt': 'v1' }, { script: 'echo built >> built.txt; test ! -f broken-build' })
  const builds = dir => readFileSync(join(dir, 'built.txt'), 'utf8').trim().split(/\r?\n/).length

  const first = await deploy()
  expect(first.log).not.toContain('a copy of what runs') // nothing runs yet
  expect(builds(dirs.source)).toBe(1)

  repo.commit({ 'app.txt': 'v2' }, 'v2')
  const second = await deploy()
  expect(second.status).toBe('success')
  expect(second.log).toContain('▸ building on a copy of what runs')
  // said before the copy too: it is the slow part
  expect(second.log).toMatch(/▸ (copying what runs|bringing the kept previous build up to date)[^]*▸ building on a copy/)
  expect(builds(dirs.source)).toBe(2) // not a fresh clone
  expect(readFileSync(join(dirs.source, 'app.txt'), 'utf8').trim()).toBe('v2') // and the new commit all the same

  repo.commit({ 'app.txt': 'v3' }, 'v3')
  expect((await deploy()).status).toBe('success')
  expect(builds(dirs.source)).toBe(3) // from the last build, not the one before it
  expect(existsSync(nextSlot(dirs))).toBe(false) // the build it replaced is put away

  repo.commit({ 'app.txt': 'v4', 'broken-build': 'x' }, 'v4, does not build')
  expect((await deploy()).status).toBe('failed')
  expect(builds(dirs.source)).toBe(3) // what runs was only read
  expect(builds(nextSlot(dirs))).toBe(4)

  repo.commit({ 'broken-build': null }, 'v4, fixed')
  const retry = await deploy()
  expect(retry.status).toBe('success')
  expect(retry.log).not.toContain('a copy of what runs')
  expect(builds(dirs.source)).toBe(5)
  expect(existsSync(nextSlot(dirs))).toBe(false)
}, 30_000)

test('a project without a deploy script is copied and fetched, not cloned again each time', async () => {
  const { repo, deploy, live } = setup({ 'app.txt': 'v1' }, { script: '' })
  expect((await deploy()).log).toContain('cloning')
  repo.commit({ 'app.txt': 'v2' }, 'v2')
  const second = await deploy()
  expect(second.status).toBe('success')
  expect(second.log).toContain('▸ building on a copy of what runs')
  expect(second.log).not.toContain('cloning')
  expect(live()).toBe('v2')
}, 30_000)

test('a version put back leaves the build that failed to start as the one to build on', async () => {
  const { repo, dirs, deploy } = setup({ 'app.txt': 'v1' }, { script: 'echo built >> built.txt' })
  const builds = dir => readFileSync(join(dir, 'built.txt'), 'utf8').trim().split(/\r?\n/).length
  expect((await deploy()).status).toBe('success')
  repo.commit({ 'app.txt': 'v2' }, 'v2')
  expect((await deploy()).status).toBe('success')
  repo.commit({ 'app.txt': 'crash' }, 'crashes at start')
  expect((await deploy()).status).toBe('failed')
  expect(builds(dirs.source)).toBe(2)
  repo.commit({ 'app.txt': 'v4' }, 'v4')
  const row = await deploy()
  expect(row.status).toBe('success')
  expect(row.log).not.toContain('a copy of what runs')
  expect(builds(dirs.source)).toBe(4)
}, 30_000)

test('a copy that fails leaves no half of one, and the deploy builds from a clone', async () => {
  const root = mkdtempSync(join(tmpdir(), 'skeppa-seed-'))
  const dirs = { source: join(root, 'source') }
  expect(await seedNextSlot(dirs)).toBe(null) // nothing runs
  mkdirSync(dirs.source)
  writeFileSync(join(dirs.source, 'v'), '1')
  const broken = async (from, to) => { mkdirSync(to); writeFileSync(join(to, 'half'), ''); throw new Error('no space left') }
  await expect(seedNextSlot(dirs, { copy: broken, sync: null })).rejects.toThrow('no space left')
  expect(existsSync(nextSlot(dirs))).toBe(false)
  expect(await seedNextSlot(dirs, { sync: null })).toEqual({ ms: expect.any(Number), synced: false })
  expect(readFileSync(join(nextSlot(dirs), 'v'), 'utf8')).toBe('1')
  expect(await seedNextSlot(dirs)).toBe(null) // one is there: a build to carry on in
  expect(readdirSync(root).sort()).toEqual(['source', 'source.next'])
})

test('a copy cut short is never taken for a slot, and the build replaced goes whole', async () => {
  const root = mkdtempSync(join(tmpdir(), 'skeppa-drop-'))
  const dirs = { source: join(root, 'source') }
  mkdirSync(dirs.source)
  writeFileSync(join(dirs.source, 'v'), '2')
  // what a panel stopped mid-copy, and one stopped mid-removal, leave behind
  mkdirSync(`${nextSlot(dirs)}.tmp`)
  writeFileSync(join(`${nextSlot(dirs)}.tmp`, 'half'), '')
  mkdirSync(`${dirs.source}.old`)
  expect(await seedNextSlot(dirs, { sync: null })).toEqual({ ms: expect.any(Number), synced: false })
  expect(readdirSync(nextSlot(dirs))).toEqual(['v'])
  await retirePreviousBuild(dirs, { keep: false })
  expect(readdirSync(root)).toEqual(['source'])
  await retirePreviousBuild(dirs, { keep: false }) // nothing there: nothing to do
})

test('with a way to sync, the build replaced is kept and the next copy is made out of it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'skeppa-sync-'))
  const dirs = { source: join(root, 'source') }
  mkdirSync(dirs.source)
  writeFileSync(join(dirs.source, 'v'), '1')
  const calls = []
  const sync = async (from, to) => { calls.push('sync'); rmSync(to, { recursive: true }); cpSync(from, to, { recursive: true }) }
  const copy = async (from, to) => { calls.push('copy'); cpSync(from, to, { recursive: true }) }

  // nothing kept yet: a whole copy
  expect((await seedNextSlot(dirs, { sync, copy })).synced).toBe(false)
  writeFileSync(join(nextSlot(dirs), 'v'), '2') // the build
  swapSlots(dirs)
  await retirePreviousBuild(dirs, { keep: true })
  expect(readdirSync(root).sort()).toEqual(['source', 'source.prev'])
  expect(readFileSync(join(previousSlot(dirs), 'v'), 'utf8')).toBe('1')

  // the next one is made out of what was kept, and uses it up
  expect((await seedNextSlot(dirs, { sync, copy })).synced).toBe(true)
  expect(calls).toEqual(['copy', 'sync'])
  expect(readdirSync(root).sort()).toEqual(['source', 'source.next'])
  expect(readFileSync(join(nextSlot(dirs), 'v'), 'utf8')).toBe('2')

  // a sync cut short by a restart is synced again, not copied whole
  renameSync(nextSlot(dirs), `${nextSlot(dirs)}.tmp`)
  expect((await seedNextSlot(dirs, { sync, copy })).synced).toBe(true)

  // a kept build no deploy used (rsync came and went) does not outlive the next one
  mkdirSync(previousSlot(dirs))
  writeFileSync(join(previousSlot(dirs), 'stale'), '')
  swapSlots(dirs)
  await retirePreviousBuild(dirs, { keep: true })
  expect(readdirSync(previousSlot(dirs))).toEqual(['v'])
  await retirePreviousBuild(dirs, { keep: false })
  expect(readdirSync(root)).toEqual(['source'])
})

test.skipIf(!syncTool())('rsync brings an older copy up to date: changed, new and deleted files, links kept', async () => {
  const root = mkdtempSync(join(tmpdir(), 'skeppa-rsync-'))
  const dirs = { source: join(root, 'source') }
  mkdirSync(join(dirs.source, 'dist'), { recursive: true })
  writeFileSync(join(dirs.source, 'same'), 'same')
  writeFileSync(join(dirs.source, 'dist', 'a.js'), 'old')
  writeFileSync(join(dirs.source, 'gone'), 'x')
  linkSync(join(dirs.source, 'dist', 'a.js'), join(dirs.source, 'linked.js'))
  expect((await seedNextSlot(dirs, { sync: null })).synced).toBe(false) // cp -a: times kept
  swapSlots(dirs)
  await retirePreviousBuild(dirs, { keep: true })
  // what a build does to what runs now
  rmSync(join(dirs.source, 'gone'))
  rmSync(join(dirs.source, 'linked.js'))
  writeFileSync(join(dirs.source, 'dist', 'a.js'), 'new!')
  linkSync(join(dirs.source, 'dist', 'a.js'), join(dirs.source, 'linked.js'))
  writeFileSync(join(dirs.source, 'added'), 'y')
  // same size, same time, other content: left alone — the rule the sync goes by
  const kept = statSync(join(previousSlot(dirs), 'same'))
  writeFileSync(join(previousSlot(dirs), 'same'), 'SAME')
  utimesSync(join(previousSlot(dirs), 'same'), kept.atime, kept.mtime)

  expect((await seedNextSlot(dirs)).synced).toBe(true)
  const next = nextSlot(dirs)
  expect(readdirSync(next).sort()).toEqual(['added', 'dist', 'linked.js', 'same'])
  expect(readFileSync(join(next, 'dist', 'a.js'), 'utf8')).toBe('new!')
  expect(statSync(join(next, 'linked.js')).ino).toBe(statSync(join(next, 'dist', 'a.js')).ino)
  expect(readFileSync(join(next, 'same'), 'utf8')).toBe('SAME')
})

test('a new version that never comes up is swapped back out, and the previous one runs again', async () => {
  const { repo, engine, deploy, live, liveState } = setup({ 'app.txt': 'v1', 'dist/index.html': '<h1>v1</h1>' }, { gateFiles: true })
  expect((await deploy()).status).toBe('success')
  const good = repo.head()

  engine.calls.length = 0
  repo.commit({ 'app.txt': 'crash', 'dist/index.html': '<h1>v2</h1>' }, 'v2, crashes at start')
  const bad = await deploy()
  expect(bad.status).toBe('failed')
  expect(bad.log).toContain('✖ the new version did not come up: it stopped (exit 1)')
  expect(bad.log).toContain('│ Error: cannot read the database')
  expect(bad.log).toContain('▸ rolling back: the previous build and its container')
  expect(bad.log).toContain('⚠ only the app went back')
  expect(bad.log).toContain('▸ the previous version runs again')
  // the very container that ran before, not a new one made from today's settings
  expect(engine.calls.filter(c => c[0] === 'create')).toHaveLength(1)
  expect(engine.running()).toEqual(['skeppa-app-shop:v1'])
  expect(live()).toBe('v1')
  expect(liveState.projects[1].deployedSha).toBe(good)
}, 30_000)

test('the gate files go live with the app, and stay the previous ones when it does not come up', async () => {
  const { repo, dirs, deploy } = setup({ 'app.txt': 'v1', 'dist/index.html': '<h1>v1</h1>' }, { gateFiles: true })
  const served = () => readFileSync(join(dirs.public, 'index.html'), 'utf8')
  expect((await deploy()).status).toBe('success')
  expect(served()).toBe('<h1>v1</h1>')
  repo.commit({ 'app.txt': 'crash', 'dist/index.html': '<h1>v2</h1>' }, 'v2, crashes')
  expect((await deploy()).status).toBe('failed')
  expect(served()).toBe('<h1>v1</h1>')
  expect(existsSync(`${dirs.public}.next`)).toBe(false) // the staged copy is gone
  repo.commit({ 'app.txt': 'v3', 'dist/index.html': '<h1>v3</h1>' }, 'v3')
  expect((await deploy()).status).toBe('success')
  expect(served()).toBe('<h1>v3</h1>')
}, 30_000)

test('the first deploy that never comes up has nothing to go back to', async () => {
  const { engine, deploy } = setup({ 'app.txt': 'crash' })
  const row = await deploy()
  expect(row.status).toBe('failed')
  expect(row.log).toContain('nothing ran before this deploy — nothing to go back to')
  expect(engine.calls.filter(c => c[0] === 'create')).toHaveLength(1)
}, 30_000)

test('a failure after the swap but before the new app runs puts the previous build back', async () => {
  const { repo, engine, deploy, live } = setup({ 'app.txt': 'v1' })
  expect((await deploy()).status).toBe('success')

  // the image cannot be had: nothing was stopped, the old container runs on
  repo.commit({ 'app.txt': 'v2' }, 'v2')
  engine.fail.hasImage = true
  const noImage = await deploy()
  expect(noImage.status).toBe('failed')
  expect(noImage.log).toContain('✖ could not start the new version: hasImage failed')
  expect(noImage.log).toContain('▸ the previous version was never stopped and runs on')
  expect(live()).toBe('v1') // a restart or a reboot starts v1, not the untried v2
  expect(engine.running()).toEqual(['skeppa-app-shop:v1'])

  // the create fails after the old one was stopped: it is started again as it was
  engine.fail.create = true
  const noCreate = await deploy()
  expect(noCreate.status).toBe('failed')
  expect(noCreate.log).toContain('▸ the previous version runs again')
  expect(noCreate.log).not.toContain('a database migration') // the new version never ran
  expect(live()).toBe('v1')
  expect(engine.running()).toEqual(['skeppa-app-shop:v1'])
}, 30_000)

test('a deployed container project is not cloned over what runs', async () => {
  const { deploy, runner } = setup({ 'app.txt': 'v1' })
  expect((await deploy()).status).toBe('success')
  await expect(runner.clone(1)).rejects.toThrow('already deployed')
}, 30_000)

test('turning the .env file off removes the copy kept beside what runs too', async () => {
  const { syncEnvFiles } = await import('../src/deploy/envfiles.js')
  const config = { appsDir: mkdtempSync(join(tmpdir(), 'skeppa-envslots-')), masterKey: 'a'.repeat(64) }
  const dirs = projectDirs(config, { slug: 'shop' })
  const places = [dirs.source, nextSlot(dirs), previousSlot(dirs), `${nextSlot(dirs)}.tmp`]
  for (const d of places) { mkdirSync(d, { recursive: true }); writeFileSync(join(d, '.env'), 'SECRET=1') }
  const db = new Database(':memory:')
  migrate(db, migrationsDir)
  syncEnvFiles(db, config, { id: 1, slug: 'shop', cwd: null, write_env_file: 0 })
  expect(existsSync(join(dirs.source, '.env'))).toBe(false)
  for (const d of places) expect(existsSync(join(d, '.env'))).toBe(false)
})

test('swapping the two places, and back', () => {
  const root = mkdtempSync(join(tmpdir(), 'skeppa-swap-'))
  const dirs = { source: join(root, 'source') }
  mkdirSync(nextSlot(dirs))
  writeFileSync(join(nextSlot(dirs), 'v'), '1')
  expect(swapSlots(dirs)).toBe(false) // nothing was there
  expect(readFileSync(join(dirs.source, 'v'), 'utf8')).toBe('1')
  mkdirSync(nextSlot(dirs))
  writeFileSync(join(nextSlot(dirs), 'v'), '2')
  expect(swapSlots(dirs)).toBe(true)
  expect(readFileSync(join(dirs.source, 'v'), 'utf8')).toBe('2')
  expect(readFileSync(join(nextSlot(dirs), 'v'), 'utf8')).toBe('1')
  swapSlots(dirs)
  expect(readFileSync(join(dirs.source, 'v'), 'utf8')).toBe('1')
})

test('up means an HTTP answer — any status — or, without a port, still running a few seconds in', async () => {
  const running = { inspectContainer: async () => ({ State: { Running: true }, RestartCount: 0 }) }
  const answering = async () => new Response('', { status: 500 })
  expect(await waitUntilUp({ engine: running, name: 'x', port: 1, fetchFn: answering })).toEqual({ up: true })

  let t = 0
  const clock = { now: () => t, sleep: async ms => { t += ms } }
  const refusing = async () => { throw new Error('ECONNRESET') }
  expect(await waitUntilUp({ engine: running, name: 'x', port: 1, timeoutMs: 2000, fetchFn: refusing, ...clock }))
    .toEqual({ up: false, reason: 'nothing answered on port 1 within 2 s' })
  t = 0
  expect(await waitUntilUp({ engine: running, name: 'x', ...clock })).toEqual({ up: true })
  const restarted = { inspectContainer: async () => ({ State: { Running: true }, RestartCount: 1 }) }
  expect((await waitUntilUp({ engine: restarted, name: 'x', port: 1, fetchFn: answering })).reason).toBe('it crashed and was restarted')
})

test('the start check is whole seconds, 5 to 600, and 30 when not given', async () => {
  const { validateProject } = await import('../src/lib/validate.js')
  const base = { name: 'x', repo_full_name: 'a/b', branch: 'main', runtime: 'container' }
  expect(validateProject({ ...base, start_timeout: 30 }).start_timeout).toBeUndefined()
  expect(validateProject({ ...base, start_timeout: 4 }).start_timeout).toBe('must be a whole number of seconds, 5 to 600')
  expect(validateProject({ ...base, start_timeout: 1.5 }).start_timeout).toBe('must be a whole number of seconds, 5 to 600')
  const db = new Database(':memory:')
  migrate(db, migrationsDir)
  db.query(`INSERT INTO projects (slug, name, repo_full_name, branch, pm2_name) VALUES ('a', 'A', 'a/b', 'main', 'a')`).run()
  expect(db.query('SELECT start_timeout FROM projects').get().start_timeout).toBe(30)
})

test('an engine that cannot rename gets the old remove — never an app left stopped', async () => {
  const { repo, engine, deploy, live } = setup({ 'app.txt': 'v1' })
  expect((await deploy()).status).toBe('success')
  repo.commit({ 'app.txt': 'v2' }, 'v2')
  engine.fail.rename = true // an error that is not "no such container"
  const row = await deploy()
  expect(row.status).toBe('success')
  expect(row.log).toContain('⚠ could not set the previous container aside (rename failed) — removed instead')
  expect(engine.running()).toEqual(['skeppa-app-shop:v2'])
  expect(engine.boxes.has('skeppa-app-shop-previous')).toBe(false)
  expect(live()).toBe('v2')
}, 30_000)
