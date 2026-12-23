import { test, expect, afterEach, spyOn } from 'bun:test'
import { Database } from 'bun:sqlite'
import { Hono } from 'hono'
import { connect } from 'node:net'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../src/app.js'
import { createLiveState } from '../src/live/state.js'
import { mountAssets, watchRequests } from '../src/lib/webfiles.js'
import { publishWeb } from '../../scripts/publish-web.js'

// The panel's own page: what it is served with, and how a new build gets in.

const CSS = '/assets/index-B7MIRxpp.css'
const PAGE = '<h1>panel</h1>'
const IMMUTABLE = 'public, max-age=31536000, immutable'

const cleanups = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()()
})

function write(dir, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
}

function panel() {
  const root = mkdtempSync(join(tmpdir(), 'skeppa-web-'))
  const webDist = join(root, 'dist')
  write(webDist, { 'index.html': PAGE, [CSS]: 'a{color:red}'.repeat(5000), 'assets/index-BxQ3abc1.js': 'x', 'assets/logo.svg': '<svg/>', 'assets/.hidden-AAAABBBB.js': 'hidden' })
  write(root, { 'secret.txt': 'SECRET' })
  // No tables: a request that asked the database anything would be a 500
  const app = createApp({ db: new Database(':memory:'), config: { webDist, masterKey: 'a'.repeat(64) }, liveState: createLiveState() })
  const errors = spyOn(console, 'error').mockImplementation(() => {})
  cleanups.push(() => errors.mockRestore())
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: app.fetch })
  cleanups.push(() => server.stop(true))
  return { server, errors, get: (path, init) => fetch(new URL(path, server.url), init) }
}

// As sent: fetch would resolve the dots before they left
function raw(server, target) {
  return new Promise((resolve, reject) => {
    let out = ''
    const socket = connect(server.port, '127.0.0.1', () => socket.write(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`))
    socket.on('data', d => { out += d })
    socket.on('close', () => resolve(out))
    socket.on('error', reject)
  })
}

test('an asset is served with its type, a hashed one for a year, without touching the database', async () => {
  const { get } = panel()
  const css = await get(CSS)
  expect(css.status).toBe(200)
  expect(css.headers.get('content-type')).toStartWith('text/css')
  expect(css.headers.get('cache-control')).toBe(IMMUTABLE)
  expect((await css.text()).length).toBe(60_000)
  expect((await get('/assets/index-BxQ3abc1.js')).headers.get('content-type')).toStartWith('text/javascript')
  expect((await get('/assets/logo.svg')).headers.get('cache-control')).toBe('no-cache') // no hash in its name
  const head = await get(CSS, { method: 'HEAD' })
  expect([head.status, await head.text()]).toEqual([200, ''])
})

test('a missing asset is a 404 nobody keeps, never the page', async () => {
  const { get, errors } = panel()
  for (const path of ['/assets/gone-AAAABBBB.js', '/assets/', '/assets/gone%0Aforged.js', '/assets/x/y.css', '/assets/.hidden-AAAABBBB.js', `${CSS}/x`]) {
    const res = await get(path)
    expect([path, res.status, res.headers.get('cache-control')]).toEqual([path, 404, 'no-store'])
    expect(res.headers.get('content-type')).not.toContain('html')
    expect(await res.text()).toBe('not found')
  }
  // each logged as it was sent, so on one line
  expect(errors.mock.calls.map(([line]) => line)).toContainEqual(expect.stringMatching(/^\[web\] GET \/assets\/gone%0Aforged\.js 404 \d+ ms$/))
})

test('the page is asked for again on every load, at / and at a client-side route', async () => {
  const { get } = panel()
  for (const path of ['/', '/index.html', '/projects/1']) {
    const res = await get(path)
    expect([path, res.status, res.headers.get('cache-control'), await res.text()]).toEqual([path, 200, 'no-cache', PAGE])
  }
})

test('no path leads out of the build, however it is encoded', async () => {
  const { server } = panel()
  for (const up of ['..', '%2e%2e', '.%2e', '%252e%252e']) {
    for (const slash of ['/', '%2f', '%5c', '\\', '%252f']) {
      for (const from of ['/', '/assets/', '/assets/x/']) {
        for (const depth of [1, 2, 3]) {
          const res = await raw(server, `${from}${`${up}${slash}`.repeat(depth)}secret.txt`)
          expect(res).toStartWith('HTTP/1.1 ')
          expect(res).not.toContain('SECRET')
        }
      }
    }
  }
})

test('200 requests in a row for a stylesheet are all answered', async () => {
  const { get } = panel()
  for (let i = 0; i < 200; i++) {
    const res = await get(CSS, { signal: AbortSignal.timeout(2000) })
    expect(res.status).toBe(200)
    expect((await res.bytes()).length).toBe(60_000)
  }
})

test('errors, slow answers and requests without an answer are logged, the rest is not', async () => {
  const lines = []
  const webDist = mkdtempSync(join(tmpdir(), 'skeppa-web-'))
  write(webDist, { 'assets/ok-AAAABBBB.js': 'x' })
  const watch = watchRequests({ slowMs: 20, warn: line => lines.push(line) })
  const app = new Hono()
  app.onError((err, c) => c.text('broken', 500))
  app.use('/slow', watch)
  app.get('/slow', async c => (await Bun.sleep(60), c.text('at last')))
  app.use('/never', watch)
  app.get('/never', () => new Promise(() => {}))
  app.use('/broken', watch)
  app.get('/broken', () => { throw new Error('disk') })
  mountAssets(app, { webDist, watch })

  await app.request('/assets/ok-AAAABBBB.js')
  expect(lines).toEqual([])
  await app.request('/assets/gone-AAAABBBB.js')
  expect(lines.pop()).toMatch(/^\[web\] GET \/assets\/gone-AAAABBBB\.js 404 \d+ ms$/)
  await app.request('/broken')
  expect(lines.pop()).toMatch(/^\[web\] GET \/broken 500 \d+ ms$/)
  await app.request('/slow')
  expect(lines.splice(0)).toEqual([expect.stringMatching(/\/slow still unanswered after \d+ ms$/), expect.stringMatching(/\/slow 200 \d+ ms$/)])
  app.request('/never')
  await Bun.sleep(60)
  expect(lines).toEqual([expect.stringMatching(/^\[web\] GET \/never still unanswered after \d+ ms$/)])
})

test('a new build goes in beside the one before it, which stays until the next', () => {
  const web = mkdtempSync(join(tmpdir(), 'skeppa-build-'))
  const at = path => join(web, 'dist', path)
  const build = v => {
    write(join(web, 'dist.next'), { 'index.html': `page ${v}`, [`assets/index-${v}.js`]: v })
    return publishWeb(web)
  }
  write(join(web, 'dist'), { 'index.html': 'page 0', 'assets/index-0.js': '0' }) // from before there was a list

  expect(build('1')).toEqual({ files: 2, removed: 0 })
  expect(readFileSync(at('index.html'), 'utf8')).toBe('page 1')
  expect(existsSync(at('assets/index-0.js'))).toBe(true)
  build('1') // the same again pushes nothing out
  expect(existsSync(at('assets/index-0.js'))).toBe(true)
  expect(build('2')).toEqual({ files: 2, removed: 1 })
  expect([0, 1, 2].map(v => existsSync(at(`assets/index-${v}.js`)))).toEqual([false, true, true])
  expect(existsSync(join(web, 'dist.next'))).toBe(false)

  // a build that made no page changes nothing
  write(join(web, 'dist.next'), { 'assets/index-3.js': '3' })
  expect(() => publishWeb(web)).toThrow('no index.html')
  expect(readFileSync(at('index.html'), 'utf8')).toBe('page 2')
  expect(existsSync(at('assets/index-1.js'))).toBe(true)
})
