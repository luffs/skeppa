import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { serveStatic } from 'hono/bun'
import { isHashedAsset } from '../deploy/publish.js'

// The panel's own page, as built into web/dist: its assets, and index.html
// for everything the client's router knows.

const SLOW_MS = 1000

// A plain file name at every level, none starting with a dot. What Vite
// writes is within this; a dot segment, a backslash or anything still
// percent-encoded is not, so nothing outside the directory can be named.
const ASSET_PATH = /^\/assets(?:\/[\w-][\w.-]*)+$/

const missing = c => c.text('not found', 404, { 'Cache-Control': 'no-store' })

// Says in the log what went wrong or took long: every error, every answer
// that took over a second — and, when that second has passed, a request that
// is still without one, so one that never gets an answer is seen too. What
// it times is the panel's own part, up to the answer being handed to Bun.
export function watchRequests({ slowMs = SLOW_MS, warn = line => console.error(line) } = {}) {
  return async (c, next) => {
    // The path as it was sent, still encoded: no line breaks in the log
    const what = `[web] ${c.req.method} ${new URL(c.req.url).pathname.slice(0, 300)}`
    const started = performance.now()
    const took = () => `${Math.round(performance.now() - started)} ms`
    const timer = setTimeout(() => warn(`${what} still unanswered after ${took()}`), slowMs)
    try {
      await next()
      if (c.res.status >= 400 || performance.now() - started >= slowMs) warn(`${what} ${c.res.status} ${took()}`)
    } finally {
      clearTimeout(timer)
    }
  }
}

// /assets/* — mounted ahead of the API and its session check. A file that is
// not there is a 404 nobody may keep, never the page: a tab opened before an
// update would get HTML where it asked for a script, and a cache in front
// would keep that. Read whole before it is answered, so what is sent is one
// file with its own length whatever a build does to the directory meanwhile.
export function mountAssets(app, { webDist, watch = watchRequests() }) {
  if (!existsSync(webDist)) return
  app.use('/assets/*', watch)
  app.all('/assets/*', async c => {
    const path = c.req.path
    const file = ASSET_PATH.test(path) ? Bun.file(join(webDist, path)) : null
    let bytes = null
    try {
      bytes = file && await file.bytes()
    } catch (err) {
      if (!['ENOENT', 'ENOTDIR', 'EISDIR'].includes(err.code)) throw err
    }
    if (!bytes) return missing(c)
    return c.body(bytes, 200, {
      'Content-Type': file.type,
      'Cache-Control': isHashedAsset(path.slice(1)) ? 'public, max-age=31536000, immutable' : 'no-cache',
    })
  })
}

// Everything else: a file of the build, or index.html. Asked for again on
// every load, so a page always names the current build's assets.
// serveStatic handles Content-Type and rejects traversal ('..', '\', '//').
export function mountPage(app, { webDist, watch = watchRequests() }) {
  if (!existsSync(webDist)) return
  // Unknown API/WS paths must 404 as JSON, not fall through to the SPA page.
  app.all('/api/*', c => c.json({ error: 'not found' }, 404))
  app.all('/ws', c => c.json({ error: 'not found' }, 404))
  const onFound = (_path, c) => c.header('Cache-Control', 'no-cache')
  app.use('*', watch)
  app.use('*', serveStatic({ root: webDist, onFound }))
  const page = serveStatic({ root: webDist, path: 'index.html', onFound })
  // An encoded line break keeps a path from matching /assets/* above
  app.get('*', (c, next) => (c.req.path.startsWith('/assets/') ? missing(c) : page(c, next)))
}
