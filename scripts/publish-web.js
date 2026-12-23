// The last step of `bun run build`: puts the panel's new build (web/dist.next)
// where the running panel serves it from (web/dist), file by file. A
// self-deploy builds in the checkout that is being served, so the directory is
// never emptied: the new assets go in first, index.html — which names them —
// last, each by a rename, so no request finds a file missing or half written.
//
// The build before this one keeps its files until the next: a page loaded
// just before an update still finds the assets it names. dist.builds.json,
// next to the directory, says which files are whose.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PAGE = 'index.html'

function listFiles(dir, rel = '') {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = rel ? `${rel}/${entry.name}` : entry.name
    return entry.isDirectory() ? listFiles(join(dir, entry.name), path) : [path]
  }).sort()
}

function readBuilds(path) {
  try {
    const { current, previous } = JSON.parse(readFileSync(path, 'utf8'))
    return Array.isArray(current) && Array.isArray(previous) ? { current, previous } : null
  } catch {
    return null
  }
}

export function publishWeb(webDir) {
  const next = join(webDir, 'dist.next')
  const dist = join(webDir, 'dist')
  const buildsPath = join(webDir, 'dist.builds.json')

  const files = listFiles(next)
  if (!files.includes(PAGE)) throw new Error(`no ${PAGE} in ${next} — did the build work?`)
  // Without a list (the first time), what is there is the build before
  const last = readBuilds(buildsPath) ?? { current: listFiles(dist), previous: [] }
  // The same build again is not a new one: the one before it stays
  const same = last.current.join('\n') === files.join('\n')
  const previous = same ? last.previous : last.current
  writeFileSync(buildsPath, JSON.stringify({ current: files, previous }))

  for (const path of [...files.filter(f => f !== PAGE), PAGE]) {
    mkdirSync(dirname(join(dist, path)), { recursive: true })
    renameSync(join(next, path), join(dist, path))
  }
  const keep = new Set([...files, ...previous])
  const removed = listFiles(dist).filter(path => !keep.has(path))
  for (const path of removed) rmSync(join(dist, path), { force: true })
  rmSync(next, { recursive: true, force: true })
  return { files: files.length, removed: removed.length }
}

if (import.meta.main) {
  const { files, removed } = publishWeb(fileURLToPath(new URL('../web', import.meta.url)))
  console.log(`published ${files} files to web/dist${removed ? `, removed ${removed} from older builds` : ''}`)
}
