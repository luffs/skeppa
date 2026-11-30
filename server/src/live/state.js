import { LazyWatch } from 'lazy-watch'
import { getSetting } from '../db/settings.js'
import { imagesDefaults } from './images.js'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { projectDirs } from '../deploy/envfiles.js'
import { protocolAdvice } from '../nodes/protocol.js'

// Single server-side LiveState object. All mutations go through this proxy so
// lazy-watch batches them into diffs that the Hub broadcasts to WS clients.
// Log lines are deliberately NOT part of LiveState (see Hub log pub/sub).
export function createLiveState() {
  return new LazyWatch({
    projects: {},
    system: {},
    users: {},
    groups: {},
    proxy: {},
    images: imagesDefaults(),
    nodes: {},
  })
}

// A node (another Skeppa server reporting here) as the Fleet page renders
// it. `online` is this process's word on its link (nodes/links.js keeps it
// current); the rest is the row. Never the hashes. '' for "none"/"never",
// per the LiveState string convention. `adminId` is who the master acts as
// over there (the agent's hello; 0 until it said): a project moored there is
// theirs, and so are the piers it may moor at.
// `protocol`/`protocolMin`: the fleet protocol range its hello said (0 =
// never said); `protocolGap` '' while that meets this panel's, else which
// side is behind — 'older' (the agent) or 'newer' (this panel).
// `rotating`: a new key is out and the agent has not dialled with it yet.
export function nodeInfo(row, online = false, { adminId = 0 } = {}) {
  const said = row.agent_protocol > 0
  const gap = said ? protocolAdvice({ protocol: row.agent_protocol, minProtocol: row.agent_min_protocol || row.agent_protocol }) : ''
  return {
    id: row.id,
    name: row.name,
    online,
    paired: Boolean(row.key_hash),
    joinExpiresAt: row.join_hash ? row.join_expires_at : '',
    lastSeenAt: row.last_seen_at,
    version: row.agent_version,
    protocol: row.agent_protocol ?? 0,
    protocolMin: row.agent_min_protocol ?? 0,
    protocolGap: gap === 'peer-older' ? 'older' : gap === 'peer-newer' ? 'newer' : '',
    rotating: Boolean(row.next_key_hash),
    adminId,
    createdAt: row.created_at,
  }
}

// The routing facts the frontend needs to build "open the app" links. The
// full harbor gate status (caddy process, routes, errors) stays on
// /api/proxy — it costs a pm2 call and only the settings view wants it.
// Empty string rather than null for "no routing": in lazy-watch diffs null
// means "key removed", so a null would never reach clients as a change.
export function getProxyInfo(db) {
  return { baseDomain: getSetting(db, 'proxy_base_domain') ?? '' }
}

// The user row as rendered by the frontend (crew list). Never includes the
// password hash.
export const USER_INFO_COLUMNS = 'id, username, role, handle, domain, created_at'

export function getUserInfo(db, id) {
  return db.query(`SELECT ${USER_INFO_COLUMNS} FROM users WHERE id = ?`).get(Number(id)) ?? null
}

// The project row as rendered by the frontend (dashboard cards, project
// header, settings form). head_* is deliberately excluded — the live
// `headCommit` is the single source of truth for that.
export const PROJECT_INFO_COLUMNS =
  'id, slug, name, owner_id, repo_full_name, git_url, branch, deploy_script, build_image, run_image, runtime, pm2_name, start_command, cwd, auto_deploy, write_env_file, build_env, subdomain, port, memory_mb, start_timeout, network_profile, host_access, networks, publish_dir, spa_fallback, gate_files, extra_hosts, host_dir, shared_dir, mounts, deployed_runtime, group_id, created_at'

// Joined with the owner so the client can build tenant-nested app URLs
// (subdomain.handle.base) without a lookup; '' for the admin/legacy case,
// per the LiveState string convention.
const PROJECT_INFO_SELECT = `SELECT ${PROJECT_INFO_COLUMNS.split(', ').map(c => 'p.' + c).join(', ')},
  COALESCE(u.role, '') AS owner_role, COALESCE(u.handle, '') AS owner_handle, COALESCE(u.domain, '') AS owner_domain
  FROM projects p LEFT JOIN users u ON u.id = p.owner_id`

export function getProjectInfo(db, id) {
  return db.query(`${PROJECT_INFO_SELECT} WHERE p.id = ?`).get(Number(id)) ?? null
}

// A pier (project group) as the frontend renders it. Piers live at the top
// of LiveState, keyed by id, and the stores bridge sends each to its owner's
// fleet next to the projects. A project names its pier with `group_id`; an
// ungrouped project has no such key on the client (null is a deletion).
export const GROUP_INFO_COLUMNS = 'id, owner_id, name, created_at'

export function getGroupInfo(db, id) {
  return db.query(`SELECT ${GROUP_INFO_COLUMNS} FROM project_groups WHERE id = ?`).get(Number(id)) ?? null
}

// The tail of the deployment history the dashboard's ship's log renders. It
// lives in LiveState so the dashboard needs no request of its own — one
// /deployments call per project on every visit was the alternative — and so
// the log updates as deploys queue, start and finish. It is longer than the
// log shows at first, so the log's Show more needs no request either; the
// client knows this number (web/src/lib/shiplog.js) to tell where a merged
// log stops being complete. The full history (with logs and commit
// messages) stays on /api/projects/:id/deployments.
export const RECENT_DEPLOYMENTS_LIMIT = 20

export function getRecentDeployments(db, projectId) {
  return db.query(
    `SELECT id, status, "trigger", commit_sha, started_at, finished_at, created_at
     FROM deployments WHERE project_id = ? ORDER BY id DESC LIMIT ?`
  ).all(Number(projectId), RECENT_DEPLOYMENTS_LIMIT).map(d => ({
    id: d.id,
    status: d.status,
    trigger: d.trigger,
    commitSha: d.commit_sha,
    startedAt: d.started_at,
    finishedAt: d.finished_at,
    createdAt: d.created_at,
  }))
}

export function projectDefaults(lastDeployment = null, info = null) {
  return {
    info,
    pm2: { status: 'unknown', uptime: null, memory: null, cpu: null },
    currentDeployment: null,
    lastDeployment,
    recentDeployments: [],
    // sha of the last successful deployment; compared against headCommit.sha
    // to detect pushed-but-undeployed commits.
    deployedSha: null,
    // latest push to the project's branch as reported by the GitHub webhook.
    headCommit: null, // { sha, message, pushedAt }
    // Whether source/ holds a checkout yet (a deploy or a Clone made one).
    // A real boolean, never null: the project page offers Clone on false.
    checkedOut: false,
  }
}

// Populate LiveState from the DB at startup. The image section's engine half
// (the local store) stays empty until the poller's first pass — it needs the
// container engine, and boot must not wait on it.
export function initLiveState(liveState, db, config = {}) {
  liveState.proxy = getProxyInfo(db)
  liveState.images = imagesDefaults(db, config)
  for (const user of db.query(`SELECT ${USER_INFO_COLUMNS} FROM users`).all()) {
    liveState.users[user.id] = user
  }
  for (const group of db.query(`SELECT ${GROUP_INFO_COLUMNS} FROM project_groups`).all()) {
    liveState.groups[group.id] = group
  }
  for (const row of db.query('SELECT * FROM nodes').all()) {
    liveState.nodes[row.id] = nodeInfo(row)
  }
  const projects = db.query(
    `${PROJECT_INFO_SELECT.replace(' FROM projects', ', p.head_sha, p.head_message, p.head_pushed_at FROM projects')}`
  ).all()
  for (const { head_sha, head_message, head_pushed_at, ...info } of projects) {
    const last = db.query(
      `SELECT id, status, finished_at, commit_sha FROM deployments
       WHERE project_id = ? AND status IN ('success', 'failed', 'cancelled')
       ORDER BY id DESC LIMIT 1`
    ).get(info.id)
    const lastSuccess = db.query(
      `SELECT commit_sha FROM deployments
       WHERE project_id = ? AND status = 'success' AND commit_sha IS NOT NULL
       ORDER BY id DESC LIMIT 1`
    ).get(info.id)
    const live = projectDefaults(
      last
        ? { id: last.id, status: last.status, finishedAt: last.finished_at, commitSha: last.commit_sha }
        : null,
      info
    )
    live.recentDeployments = getRecentDeployments(db, info.id)
    if (config.appsDir) live.checkedOut = existsSync(join(projectDirs(config, info).source, '.git'))
    live.deployedSha = lastSuccess?.commit_sha ?? null
    live.headCommit = head_sha
      ? { sha: head_sha, message: head_message, pushedAt: head_pushed_at }
      : null
    liveState.projects[info.id] = live
  }
}
