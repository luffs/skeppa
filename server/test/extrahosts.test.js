import { test, expect } from 'bun:test'
import { Database } from 'bun:sqlite'
import { Hono } from 'hono'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { migrate } from '../src/db/migrate.js'
import { setSetting } from '../src/db/settings.js'
import { createLiveState } from '../src/live/state.js'
import { projectRoutes } from '../src/routes/projects.js'
import { buildCaddyConfig, createProxy, staticRoot } from '../src/proxy/index.js'
import { parseHosts, formatHosts, projectHosts } from '../src/lib/hosts.js'
import { planReassign, reassignUsers } from '../src/lib/reassign.js'

// projects.extra_hosts, host_dir, shared_dir: one project under several
// names — a monorepo's admin UI, client and so on in front of one backend —
// each reading its own folder of the published snapshot where the gate
// serves files.

const migrationsDir = fileURLToPath(new URL('../src/db/migrations', import.meta.url))

function setup() {
  const db = new Database(':memory:')
  migrate(db, migrationsDir)
  db.query("INSERT INTO users (username, password_hash, role) VALUES ('cap', 'x', 'admin')").run()
  db.query("INSERT INTO users (username, password_hash, role, handle) VALUES ('bob', 'x', 'tenant', 'bob')").run()
  setSetting(db, 'proxy_base_domain', 'example.com')
  const config = {
    appsDir: mkdtempSync(join(tmpdir(), 'skeppa-hosts-')),
    dataDir: mkdtempSync(join(tmpdir(), 'skeppa-hosts-data-')),
    masterKey: 'a'.repeat(64), selfPm2Name: 'skeppa', sandbox: 'host',
  }
  const liveState = createLiveState()
  const applied = []
  const proxy = { apply: async () => { applied.push(1) } }
  const as = user => {
    const app = new Hono()
    app.use('*', (c, next) => {
      c.set('user', user)
      c.set('session', { id: 'sess', user_id: user.id })
      return next()
    })
    app.route('/', projectRoutes({ db, config, liveState, proxy }))
    return app
  }
  const user = id => db.query('SELECT * FROM users WHERE id = ?').get(id)
  const post = (id, body) => as(user(id)).request('/', { method: 'POST', body: JSON.stringify(body) })
  const patch = (id, projectId, body) => as(user(id)).request(`/${projectId}`, { method: 'PATCH', body: JSON.stringify(body) })
  const routes = () => buildCaddyConfig(db, config).apps.http.servers.skeppa.routes
  const routeFor = host => routes().find(r => r.match?.[0].host.includes(host))
  return { db, config, liveState, applied, post, patch, routes, routeFor }
}

const ARCH = { name: 'Arch', git_url: 'https://example.com/arch.git', runtime: 'container', subdomain: 'login', port: 8787 }
const PROXY = { handler: 'reverse_proxy', upstreams: [{ dial: 'localhost:8787' }], load_balancing: { try_duration: '10s', try_interval: '250ms' } }
const fields = async res => (await res.json()).fields

test('the lines: a name, or a name and its folder — normalized, and refused by the line', () => {
  expect(parseHosts(' Client : /client/ \n\ntizen:./sites/tizen\napi ')).toEqual({
    hosts: [{ subdomain: 'client', dir: 'client' }, { subdomain: 'tizen', dir: 'sites/tizen' }, { subdomain: 'api', dir: '' }],
    error: '',
  })
  expect(formatHosts(parseHosts('client:client\napi').hosts)).toBe('client:client\napi')
  expect(parseHosts('').hosts).toEqual([])
  expect(parseHosts('a.b').error).toContain('"a.b"')
  expect(parseHosts('@').error).toContain('"@"') // the root stays with the project's own subdomain
  expect(parseHosts('client:../secrets').error).toContain('safe relative path')
  expect(parseHosts('client:/etc/../x').error).toContain('safe relative path')
  expect(parseHosts('client\nclient:x').error).toContain('listed twice')
  // no subdomain, no route for the extra names to ride on
  expect(projectHosts({ subdomain: null, extra_hosts: 'client' })).toEqual([])
  expect(projectHosts({ subdomain: 'login', host_dir: 'cms', extra_hosts: 'client:client' }))
    .toEqual([{ subdomain: 'login', dir: 'cms' }, { subdomain: 'client', dir: 'client' }])
})

test('an app without gate files answers every one of its names the same: one route', async () => {
  const { post, routes, routeFor, config } = setup()
  const res = await post(1, { ...ARCH, extra_hosts: 'client\ntizen' })
  expect(res.status).toBe(201)
  expect((await res.json()).extra_hosts).toBe('client\ntizen')
  expect(routes().length).toBe(2) // the project, and the 404 for unknown hosts
  expect(routeFor('client.example.com')).toEqual({
    match: [{ host: ['login.example.com', 'client.example.com', 'tizen.example.com'] }],
    handle: [PROXY],
  })
  // folders mean nothing without files: nothing of the snapshot is in the config
  expect(JSON.stringify(routes())).not.toContain(config.appsDir.replaceAll('\\', '\\\\'))
})

test('with gate files each name reads its own folder of the snapshot, then the shared one, then the app', async () => {
  const { post, routeFor, config } = setup()
  expect((await post(1, {
    ...ARCH, gate_files: true, publish_dir: 'publish', host_dir: 'cms', shared_dir: 'shared', extra_hosts: 'client:client\ntizen',
  })).status).toBe(201)
  const snapshot = staticRoot(config, 'arch')
  const rootsOf = host => {
    const [handler] = routeFor(host).handle
    return handler.routes.map(r => r.match?.[0].file?.root ?? (r.handle[0].handler === 'reverse_proxy' ? 'app' : '?'))
  }
  const shared = join(snapshot, 'shared')
  expect(rootsOf('login.example.com')).toEqual([join(snapshot, 'cms'), join(snapshot, 'cms'), shared, shared, 'app'])
  expect(rootsOf('client.example.com')).toEqual([join(snapshot, 'client'), join(snapshot, 'client'), shared, shared, 'app'])
  // a name without a folder reads the top of the snapshot
  expect(rootsOf('tizen.example.com')).toEqual([snapshot, snapshot, shared, shared, 'app'])
  // files are GET/HEAD only, from either folder; the app keeps every other method
  const [handler] = routeFor('client.example.com').handle
  for (const r of handler.routes.slice(0, 4)) {
    expect(r.match[0].method).toEqual(['GET', 'HEAD'])
    expect(r.terminal).toBe(true)
    expect(r.handle.at(-1).routes.at(-1).handle[0]).toEqual({ handler: 'file_server', root: r.match[0].file.root })
  }
  expect(handler.routes.at(-1)).toEqual({ handle: [PROXY] })
})

test('a static site with several names: a folder each, shared files before the single-page fallback', async () => {
  const { post, routeFor, config } = setup()
  expect((await post(1, {
    name: 'Docs', git_url: 'https://example.com/docs.git', runtime: 'static', subdomain: 'docs',
    host_dir: 'en', shared_dir: 'assets', extra_hosts: 'docs-sv:sv', spa_fallback: true,
  })).status).toBe(201)
  const snapshot = staticRoot(config, 'docs')
  const [handler] = routeFor('docs-sv.example.com').handle
  const own = join(snapshot, 'sv')
  const shared = join(snapshot, 'assets')
  expect(handler.routes.slice(0, 4).map(r => r.match[0].file.root)).toEqual([own, own, shared, shared])
  expect(handler.routes.slice(0, 4).every(r => r.terminal && !r.match[0].method)).toBe(true)
  // then exactly what a static site always was, on the name's own folder
  expect(handler.routes[4].match).toEqual([{ file: { root: own, try_files: ['{http.request.uri.path}', '/index.html'] } }])
  expect(handler.routes.at(-1).handle[0]).toEqual({ handler: 'file_server', root: own })

  // and without a shared folder a site's routes are unchanged by the feature
  const plain = setup()
  await plain.post(1, { name: 'Docs', git_url: 'https://example.com/docs.git', runtime: 'static', subdomain: 'docs', extra_hosts: 'docs-sv:sv' })
  const [h] = plain.routeFor('docs-sv.example.com').handle
  expect(h.routes.map(r => r.handle[0].handler)).toEqual(['encode', 'headers', 'headers', 'file_server'])
  expect(h.routes.at(-1).handle[0].root).toBe(join(staticRoot(plain.config, 'docs'), 'sv'))
})

test('a name is routed once: against other projects\' subdomains and extra names, in the same namespace only', async () => {
  const { post, patch } = setup()
  const arch = await (await post(1, { ...ARCH, extra_hosts: 'client' })).json()
  // another project of an admin may take neither name, in either field
  expect(await fields(await post(1, { ...ARCH, name: 'Dev', port: 8788, subdomain: 'client' }))).toEqual({ subdomain: 'subdomain already routed' })
  expect(await fields(await post(1, { ...ARCH, name: 'Dev', port: 8788, subdomain: 'dev', extra_hosts: 'dev-client\nlogin' })))
    .toEqual({ extra_hosts: '"login" is already routed' })
  expect(await fields(await post(1, { ...ARCH, name: 'Dev', port: 8788, subdomain: 'dev', extra_hosts: 'client' })))
    .toEqual({ extra_hosts: '"client" is already routed' })
  // a second instance under its own names is fine
  expect((await post(1, { ...ARCH, name: 'Dev', port: 8788, subdomain: 'dev', extra_hosts: 'dev-client\ndev-tizen' })).status).toBe(201)
  // a tenant's names live under their handle: no clash with the admin's
  const bobs = await post(2, { ...ARCH, name: 'Bobs', port: 8789, subdomain: 'login', extra_hosts: 'client' })
  expect(bobs.status).toBe(201)
  // saving a project again does not collide with itself
  expect((await patch(1, arch.id, { extra_hosts: 'client\ntizen' })).status).toBe(200)
})

test('what is refused: unreadable lines, the subdomain repeated, names without a subdomain, folders that leave the snapshot', async () => {
  const { post, patch, db } = setup()
  expect(await fields(await post(1, { ...ARCH, extra_hosts: 'Client.Example' }))).toHaveProperty('extra_hosts')
  expect(await fields(await post(1, { ...ARCH, extra_hosts: 'login' }))).toEqual({ extra_hosts: '"login" is the subdomain already' })
  expect(await fields(await post(1, { ...ARCH, subdomain: null, extra_hosts: 'client' })))
    .toEqual({ extra_hosts: 'set the subdomain first — these names are routed with it' })
  expect(await fields(await post(1, { ...ARCH, host_dir: '../other', shared_dir: 'a/../../b' })))
    .toEqual({ host_dir: 'must be a safe relative path', shared_dir: 'must be a safe relative path' })
  expect(db.query('SELECT COUNT(*) AS n FROM projects').get().n).toBe(0)

  // clearing the subdomain of a project that has more names is refused the same way
  const arch = await (await post(1, { ...ARCH, extra_hosts: 'client', host_dir: '/cms/' })).json()
  expect(arch.host_dir).toBe('cms')
  expect(await fields(await patch(1, arch.id, { subdomain: null }))).toHaveProperty('extra_hosts')
  // a PATCH that does not mention them leaves them alone
  const renamed = await (await patch(1, arch.id, { name: 'Arch 2' })).json()
  expect([renamed.extra_hosts, renamed.host_dir, renamed.shared_dir]).toEqual(['client', 'cms', ''])
})

test('a change to the names or the folders re-applies the gate at once', async () => {
  const { post, patch, applied } = setup()
  const arch = await (await post(1, { ...ARCH, gate_files: true })).json()
  for (const change of [{ extra_hosts: 'client:client' }, { host_dir: 'cms' }, { shared_dir: 'shared' }]) {
    applied.length = 0
    expect((await patch(1, arch.id, change)).status).toBe(200)
    expect(applied.length).toBe(1)
  }
  applied.length = 0
  await patch(1, arch.id, { extra_hosts: 'client:client', host_dir: 'cms' }) // nothing new
  expect(applied.length).toBe(0)
})

test('the gate\'s status lists a project once, with its other names', async () => {
  const { db, config, post } = setup()
  await post(1, { ...ARCH, extra_hosts: 'client\ntizen' })
  const proxy = createProxy({ db, config, fetchFn: async () => ({ ok: true }), pm2: { describe: async () => null }, which: () => '/usr/bin/caddy' })
  const listed = (await proxy.status()).routes
  expect(listed.map(r => [r.host, r.more_hosts])).toEqual([['login.example.com', ['client.example.com', 'tizen.example.com']]])
})

test('a move to another owner counts every name: each new address is shown, and one taken there blocks it', async () => {
  const { db, post } = setup()
  db.query("INSERT INTO users (username, password_hash, role, handle) VALUES ('eve', 'x', 'tenant', 'eve')").run()
  await post(2, { ...ARCH, name: 'Bobs', subdomain: 'app', extra_hosts: 'client' })
  const plan = async toId => {
    const { from, to } = reassignUsers(db, 2, toId)
    return planReassign({ db }, from, to)
  }
  let moved = await plan(3)
  expect(moved.blockers).toEqual([])
  expect(moved.changes.filter(c => c.kind === 'address')).toEqual([
    { project: 'Bobs', kind: 'address', before: 'https://app.bob.example.com', after: 'https://app.eve.example.com' },
    { project: 'Bobs', kind: 'address', before: 'https://client.bob.example.com', after: 'https://client.eve.example.com' },
  ])
  // eve already routes "client" as an extra name of her own
  await post(3, { ...ARCH, name: 'Eves', port: 8790, subdomain: 'shop', extra_hosts: 'client' })
  moved = await plan(3)
  expect(moved.blockers).toEqual([{ project: 'Bobs', reason: 'its name "client" is already routed for eve by Eves' }])
})
