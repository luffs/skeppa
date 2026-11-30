// projects.extra_hosts: more names the harbor gate routes to one project,
// each with the folder of the published snapshot it reads first. Stored as
// text, one per line — `subdomain` or `subdomain:folder` — like host mounts.
//
// A name is a subdomain like the project's own, in the same namespace (a
// tenant's under their handle or domain); '@' stays with the project's own
// subdomain. A folder is a path inside the snapshot, which holds only regular
// files the panel copied (deploy/publish.js) — so the whitelist below is all
// that stands between it and the gate's file server.
import { SUBDOMAIN_RE, isValidCwd } from './validate.js'

export const MAX_EXTRA_HOSTS = 20

// A folder as stored: no leading ./, no slashes at either end; '' = the top.
export function normalizeDir(value) {
  if (typeof value !== 'string') return ''
  return value.trim().replace(/^(\.\/)+/, '').replace(/^\/+|\/+$/g, '')
}

// Text → { hosts: [{ subdomain, dir }], error }. `error` names the first
// line that cannot be read; hosts is then what could be.
export function parseHosts(text) {
  const hosts = []
  let error = ''
  const lines = String(text ?? '').split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  for (const line of lines) {
    const at = line.indexOf(':')
    const subdomain = (at < 0 ? line : line.slice(0, at)).trim().toLowerCase()
    const dir = at < 0 ? '' : normalizeDir(line.slice(at + 1))
    if (!SUBDOMAIN_RE.test(subdomain)) {
      error ||= `"${line}": a name is lowercase letters, digits and dashes`
    } else if (!isValidCwd(dir)) {
      error ||= `"${line}": the folder must be a safe relative path`
    } else if (hosts.some(h => h.subdomain === subdomain)) {
      error ||= `"${subdomain}" is listed twice`
    } else {
      hosts.push({ subdomain, dir })
    }
  }
  if (!error && hosts.length > MAX_EXTRA_HOSTS) error = `at most ${MAX_EXTRA_HOSTS} names`
  return { hosts, error }
}

export function formatHosts(hosts) {
  return hosts.map(h => (h.dir ? `${h.subdomain}:${h.dir}` : h.subdomain)).join('\n')
}

// Every name a project row is routed under, its own subdomain first:
// [{ subdomain, dir }]. Empty without a subdomain — the extra names ride on
// the project's route, and there is none.
export function projectHosts(row) {
  if (!row?.subdomain) return []
  return [
    { subdomain: row.subdomain, dir: row.host_dir ?? '' },
    ...parseHosts(row.extra_hosts).hosts,
  ]
}
