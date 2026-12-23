# ⛵ Skeppa

A self-hosted deploy panel that turns a git push into a running app on your own Linux server. Deploys private GitHub repos via webhooks, manages encrypted ENV variables, and runs each app as a pm2 process or in its own rootless-podman container — with per-project network isolation for code you don't fully trust — or publishes it as a static site with no process at all.

- Add a project by picking a private GitHub repo + branch — or any public git URL (GitLab, Codeberg, anywhere), updated with a manual check instead of a webhook
- Automatic deploy on push (GitHub App webhook, HMAC-verified) or manually from the UI
- Per-project deploy script and ENV vars (AES-256-GCM encrypted at rest)
- Run each app under pm2 or in a rootless-podman container — with per-project network profiles, memory caps and crash-loop alerts
- Static sites (Vite, docs, plain HTML) served straight from the panel's proxy — nothing to start, nothing to keep alive
- Live status and live deploy logs as [lazy-storage](https://www.npmjs.com/package/lazy-storage) stores over one WebSocket (per-user by store, [lazy-watch](https://www.npmjs.com/package/lazy-watch) diffs on the wire)
- Optional extras once you're running: a throwaway-container build sandbox, managed images (Shipyard), wildcard subdomain routing (harbor gate), webhook notifications (ntfy/Discord/Slack)

Stack: Bun, Hono, SQLite (`bun:sqlite`), Vue 3 (Options API) + Vite, pm2 + rootless podman. Plain ES6 JavaScript, no TypeScript.

## Quickstart — zero to first deploy

You need a Linux server and a domain; the rest takes about ten minutes.

**1. On the server** — as a dedicated non-root user (e.g. `skeppa`):

```bash
curl -fsSL https://bun.sh/install | bash    # Bun ≥ 1.1 — skip if installed
sudo apt install nodejs                     # pm2 runs on Node — skip if `node -v` works (admin, once)
bun install -g pm2                          # pm2 — skip if installed
git clone <this repo> ~/skeppa && cd ~/skeppa
bun scripts/install.js
```

Beyond that one system Node install, no sudo is needed — everything (checkout, config,
data, apps) defaults to the panel user's home.

The interactive installer does the rest: creates the master-key file (chmod 600 — an existing
key is never overwritten) and the data/apps directories, writes the panel config to
`~/.skeppa/config`, builds the frontend, creates the admin user and starts the panel under
pm2, ending with the `pm2 startup` command that makes pm2 itself start at boot. Re-running
the installer is safe.

<details>
<summary>Manual install (what the script does), and why it runs pm2 save when it does</summary>

```bash
bun install && bun run build
mkdir -p ~/.skeppa && openssl rand -hex 32 > ~/.skeppa/master.key && chmod 600 ~/.skeppa/master.key
cp .env.example ~/.skeppa/config   # then check DATA_DIR — everything else defaults sensibly
mkdir -p ~/apps ~/.local/share/skeppa
bun scripts/seed.js admin <your-password>
pm2 start ecosystem.config.cjs && pm2 save && pm2 startup
```

The config lives at `~/.skeppa/config` (KEY=VALUE, same keys as `.env.example`) — one fixed
home regardless of which checkout the panel runs from; the process environment overrides it
per key, so a repo `.env` still works as a dev-time override.

Run `pm2 save` only while the panel is the sole pm2 process — the installer does it at exactly
that moment. Deployed apps are deliberately kept out of the pm2 dump: `pm2 save` writes every
process's environment in plaintext to `~/.pm2/dump.pm2`, which would defeat the ENV encryption.
After a server reboot the panel starts its apps again by itself (with freshly decrypted ENV),
so the dump never needs them.

</details>

**2. HTTPS in front** — the panel listens on `http://localhost:3000` and must only be exposed
through an HTTPS reverse proxy (it uses cookie sessions and carries deploy secrets — never
plain HTTP). It binds loopback only by default, so the reverse proxy is also the only way
in; set `HOST=0.0.0.0` in the panel config if you really need direct LAN access. Caddy:

```caddy
deploy.example.com {
    reverse_proxy localhost:3000    # Caddy proxies WebSocket upgrades automatically
}
```

<details>
<summary>nginx instead</summary>

Remember to proxy the WS upgrade on `/live`:

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
}
```

</details>

**3. In the browser** — open `https://deploy.example.com` (the real domain, not `localhost`:
the GitHub webhook URL is derived from the address you're browsing), log in, and follow the
first-run checklist waiting on the dashboard:

1. **Create GitHub App** — one button under Settings; GitHub shows the app pre-filled and the
   credentials land in Skeppa automatically (details: [GitHub App setup](#github-app-setup))
2. **Install the app** on the repos you want to deploy, when GitHub offers it
3. **Moor a project** — pick repo + branch (or check "External repository" and paste any
   public git URL), give it a deploy script (e.g.
   `bun install && bun run build`) and a start command (e.g. `bun run start`; leave empty for
   build-only projects), and add ENV vars under the project's Manifest tab
4. **Push to the branch** — the deploy starts by itself; watch the live log in the project view

If a push doesn't start a deploy, open **Settings → GitHub App**: the panel lists GitHub's
recent webhook deliveries (event, response code, age) straight from GitHub's log, with a
Redeliver button to resend one once you've fixed the cause — usually a webhook URL that isn't
reachable over HTTPS from the internet.

Everything below is reference for once you're sailing.

## Day-to-day

- ENV vars are decrypted in memory on each deploy and injected into the running process and,
  unless **Inject ENV into the deploy script** is off for the project, the deploy script. Turn it
  off for repos whose dependencies you don't fully trust — the build then gets a minimal
  environment and no `.env`, so a poisoned postinstall has nothing to take (tenant projects
  default to off). Nothing is written to disk. If something in the app reads `.env` from disk
  itself (e.g. Vite at build time), enable **"Write a plaintext .env file into the app"** in
  the project settings: the panel then maintains `shared/.env` (0600) plus a copy in the
  working dir, and deletes both when the toggle is turned off.
- Many ENV vars at once: on the Manifest tab, **Paste variables** adds `.env` lines to the list
  (a key already there gets the new value) without revealing the others, and **Edit as text**
  shows the whole set as `.env` text to edit, rename or copy out. Both preview what a save
  adds, changes and removes, and point at any line they cannot read. Only names and values are
  stored, so comments and order are not kept. Multi-line values (a private key, say) are kept
  intact and get a multi-line box in the rows.
- Apps live in `APPS_DIR/<slug>/source` (git working copy); durable files go in
  `APPS_DIR/<slug>/shared`.
- While a deploy runs, a second trigger queues (max 1; a newer one replaces it). Deploys are
  sequential per project, parallel across projects.
- Stopping an app through the panel also turns off its start-at-boot flag, so it stays stopped
  across reboots; starting or deploying it turns the flag back on. After a reboot the panel
  restarts its apps itself.

## GitHub App setup

Skeppa uses a GitHub App (not OAuth, not a PAT) for repo listing, clone tokens and webhooks.

Log in to the panel, open **Settings → GitHub App** and press **Create GitHub App**. GitHub
shows the app pre-filled ([manifest flow](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest):
webhook URL, read-only Contents/Metadata permissions and the push event are already set — only
the name is yours to tweak). Confirm it, and the App ID, private key and webhook secret land in
Skeppa automatically. GitHub then offers to **install** the app: pick the repos you want to
deploy and you are sent back to the panel, which verifies the connection. To create the app
under an organization, put the org name in the field next to the button.

Do this from the panel's real HTTPS address — the webhook URL is derived from the address in
your browser, so a panel browsed via `localhost` would register an unreachable webhook.

The app supports more than one installation: make it public in its GitHub settings and a
friend can install it on their own repo — that repo then shows up in your repo picker,
deploys on their pushes like any other, and is cloned with tokens scoped to their
installation. They are granting your panel read access to that repo; nothing else of theirs.

<details>
<summary>Manual setup (what the button automates)</summary>

1. GitHub → Settings → Developer settings → GitHub Apps → **New GitHub App**
   - Webhook URL: `https://deploy.example.com/api/webhooks/github`
   - Webhook secret: a long random string (`openssl rand -hex 24`)
   - Repository permissions: **Contents: Read-only**, **Metadata: Read-only**
   - Subscribe to events: **Push**
2. Generate a **private key** (downloads a `.pem`)
3. **Install the app** on your account/org, selecting the repos you want to deploy
4. In Skeppa → Settings, paste the App ID, the PEM private key, and the webhook secret

</details>

## Containers (rootless podman)

Everything in this section needs rootless podman set up once, all as an admin user — the
panel user deliberately has no sudo, and may well have no login at all:

```bash
sudo apt install podman uidmap      # or your distro's equivalent
sudo loginctl enable-linger skeppa  # your panel user — starts its user manager, keeps it alive
sudo systemctl --user -M skeppa@ enable --now podman.socket
```

The `-M skeppa@` form needs systemd ≥ 248 (Debian 12 qualifies). On older systems run the
last step in a panel-user shell instead: `sudo su - skeppa`, then
`export XDG_RUNTIME_DIR=/run/user/$(id -u)` first — without it `systemctl --user` cannot
find the bus, which is also why running it straight from `su` fails.

Podman 3.0 or newer (check with `podman --version`, as the panel user): a deploy sets the
replaced container aside by renaming it, which older engines cannot do. Rootless Docker works
too — its socket is wire-compatible; point `CONTAINER_SOCKET` at it.

### Running apps in containers

Switch **Runtime** from pm2 to container in the project settings. On the next deploy (or
restart) the app is recreated as `skeppa-app-<slug>`: source mounted **read-only** at `/app`,
the durable `shared/` dir writable at `/data`, the start command run via `/bin/sh`, the routed
port published on `127.0.0.1` only, and ENV injected through the engine API. The app cannot
read the panel, the master key or other apps — this is the isolation pm2 cannot give you.
**Run image** overrides the container image (default: the build image, then the panel default).

Semantics match the pm2 runtime: crash restarts are handled by the engine (`on-failure`, max
10 retries), start/restart from the panel recreates the container with freshly decrypted ENV,
stop keeps it stopped (also across reboots — same start-at-boot flag), and after a server
reboot the panel recreates running apps itself. The panel and the harbor gate proxy always run
under pm2; the panel refuses `runtime: container` for its own project. A per-project **memory
limit** becomes a hard engine cap — past it the app is OOM-killed and restarted, so a leak
crashes one project instead of starving the server. The log view keeps a **Previous** tab with
the tail of the container the last deploy replaced — the post-mortem for "it crashed and then
I deployed".

**A deploy never builds under the running app.** A container (or static) project has two
build places: `source/`, what runs, and `source.next/`, where the deploy fetches and builds.
A build that fails changes nothing the app sees — not even after a restart. One that works is
swapped in by renaming the two, and the app's container is recreated on it; the image is
pulled or built *before* the old container is stopped. The deploy then waits for the new
version to answer on its port (any HTTP status counts) for up to its **Start check**
(Runtime → Resources, 30 s by default). The old container is only stopped and set aside
meanwhile. If anything fails after the swap — the image, the start, the check — the deploy
fails, the last lines the new version printed go into the log, the previous build goes back
into `source/` and the old container is started again exactly as it was, gate files included
(they go live only once the app is up). Only the
app's files go back: a database migration the new version ran stays done. The cost is one
more copy of the checkout, `node_modules` and the build on disk per project; anything the app
needs to keep belongs in `/data`. pm2 projects, the panel among them, still build in place.

During the swap itself the harbor gate holds requests instead of answering 502: it keeps
trying the port for up to 10 s, so a visitor waits a second or two. A request the app never
received is retried whatever its method; once the port accepts connections but the app is not
listening yet, only `GET`/`HEAD` are. The flip side: an app that is really down makes each
request wait those 10 s before the 502.

One trade-off to know: the engine stores a created container's spec — ENV included — under
`~/.local/share/containers` (panel-user-only permissions). Exclude that directory from backups,
like the master key.

### Host mounts (a network share in a container)

An admin can mount server directories into a container app under **Rigging → Runtime → Host
mounts**, one per line in `podman run -v` shape: `/mnt/nas/media:/media:ro`. Nothing is
mountable until the panel config names where mounts may come from:

```
MOUNT_ROOTS=/mnt/nas            # colon- or comma-separated; / is never accepted
```

Mount the share on the host first (fstab or a systemd mount, with `x-systemd.automount` so it
is there when the panel recreates containers after a reboot). Rootless podman maps the
container's root to the panel user, so give that user the files: `uid=`/`gid=` for CIFS, a
matching uid (or `all_squash,anonuid=`) on the NFS server. Rootless podman cannot mount NFS or
CIFS volumes itself, which is why the share is mounted on the host and bound in.

Mounts are checked when saved and again, on the real paths with symlinks resolved, each time
the container is created; one that is missing or out of bounds refuses the create and leaves
the running container alone. Never mountable, whatever the roots: the panel's data, the apps
directory, the panel checkout and its config/master-key directory. Container paths `/`,
`/app`, `/data` itself, `/proc`, `/sys` and `/dev` are refused. Only admins set mounts — a
tenant's project keeps the ones an admin gave it, read-only in their view, and a Crew move
to a tenant is refused while a project has any. The deploy script's build sandbox never gets
them. Applies on the next deploy or restart.

### Network profiles

A container project is **open** (internet and LAN, as before) or **restricted**: no internet,
no LAN, no host — enforced by having no route out at all — while its published port stays
routable, so a restricted app still serves traffic through the harbor gate. **Shared networks**
connect the containers that list the same name (they reach each other by container name, e.g.
`skeppa-app-postgres`) and never grant internet, so the typical pairing is an open app and a
restricted database sharing one network. A separate **host access** toggle lets an open project
reach services on the server's own `127.0.0.1`, which rootless podman otherwise denies.

### Build sandbox

By default the deploy script runs as a shell **on the host, as the panel user** — simple, but
it means a malicious or compromised repo's deploy script can read anything the panel can. With
`SKEPPA_SANDBOX=podman` in the panel config, every deploy script runs in a throwaway container
from the project's **Build image** instead: only `APPS_DIR/<slug>/source` is mounted (at
`/work`), ENV travels in memory via the engine API, and the script cannot see the master key,
the database, other apps or the panel user's home. There is no silent fallback: if the engine
is unreachable the deploy fails with instructions rather than running unsandboxed.

<details>
<summary>Build sandbox mechanics</summary>

- Build image default: `docker.io/oven/bun:1` — override per project or via `BUILD_IMAGE`.
  The image needs `/bin/sh`; network is available for registry access.
- Rootless podman maps container-root to the panel user, so files the build writes
  (e.g. `node_modules`) have the right owner on the host.
- Script output streams into the deploy log exactly as in host mode.

</details>

### Shipyard — managed images

Need a custom image (say bun **and** node in one)? Open **Shipyard** in the masthead: give it a
name and a Containerfile, press Build. The image lands in the engine store as
`localhost/skeppa/<name>:latest` and shows up as a suggestion in the projects' Build/Run image
fields. The Containerfile lives in the panel database, so these images are reproducible state:
a missing image — pruned store, fresh server — is rebuilt from the stored Containerfile
automatically instead of pulled. Pressing **Build** refreshes the `FROM` bases, so a moving tag
like `oven/bun:1` picks up new upstream releases; pin an exact version in the Containerfile if
you want updates to be an explicit, visible edit instead.

<details>
<summary>Image store, updates and self-heal in detail</summary>

- The local image store (sizes, dangling layers, which project uses what) is listed alongside,
  with per-image pull/remove and a safe dangling-only prune (dangling = untagged layers left
  behind when a tag moves; removing a tagged-but-unused image is the ✕ button's job).
- Manual **Build** pulls fresh `FROM` bases; automatic self-heal rebuilds use cached bases so a
  pruned store restores fast and offline.
- Registry images used directly by projects have a **Pull** button in the local store — the
  panel's `podman pull`. Either way an update reaches apps on their next restart or deploy,
  and the replaced layers show up as dangling for pruning.
- Builds have an empty context: `FROM`/`RUN`/`ENV`… work, `COPY` of local files does not.
- Private registries are not supported by the panel's auto-pull — `podman pull` once manually
  as the panel user instead.

</details>

## Subdomain routing (harbor gate)

Give each app a subdomain instead of a port number: set a **base domain** under Settings →
Harbor gate, then a **subdomain** on each project's settings (every project gets an
auto-assigned port at creation — override it if you care which one). A panel-owned Caddy
instance (pm2 process `skeppa-proxy`, plain HTTP, requires the `caddy` binary on the panel
user's PATH) routes `subdomain.<base domain>` → `localhost:<port>`, and the routed port is
injected into the app's environment as `PORT`. Your system Caddy forwards the wildcard to it
with the one static block the panel shows you, and keeps owning TLS — give the wildcard a
DNS-01 certificate or add `tls { on_demand }` to the block. A project whose subdomain is `@`
sits at the base domain itself (one per panel; the snippet then adds a block for the bare
domain). No wildcard yet? The gate routes by `Host`, so a system Caddy block per name
(`app.example.com { reverse_proxy 127.0.0.1:8100 }`) works just as well. The gate listens on
`127.0.0.1` only, so nothing reaches an app past the system Caddy. It trusts the system Caddy
on loopback, so an app sees the `X-Forwarded-For`, `-Proto` and `-Host` it sent: the client's
address, and `https`, not `127.0.0.1` and `http`.

That takes **Caddy 2.6.3 or later** — install it from
[Caddy's own apt repository](https://caddyserver.com/docs/install#debian-ubuntu-raspbian):
Ubuntu 24.04 and Debian 12 ship 2.6.2. An older gate still routes, serves files and caches
the same way; the panel leaves the trust setting out (an older Caddy refuses the whole config
over it) and Rigging → Harbor gate shows a warning, because apps then see every request as
plain `http` from `127.0.0.1` — no Secure cookies decided by the scheme, `http://` in
absolute URLs, and no client addresses for rate limits or logs. Before 2.5 Caddy passes the
headers through instead, from anyone who can reach the gate's port directly. After upgrading
Caddy, run `pm2 restart skeppa-proxy` before pressing Apply: the gate keeps running the old
binary until it is restarted, and that one would refuse the newer config (it keeps serving its
current routes, and Rigging shows the refusal).

Tenant projects route under their owner's handle — `app.bob.example.com` — so subdomains
only collide within one namespace. Each tenant that routes something adds one more
one-label wildcard block (`*.bob.example.com`) to the system Caddy; the panel shows every
block it needs under Rigging → Harbor gate, and with DNS-01 each gets its certificate
automatically. A tenant can bring a domain of their own instead (Rigging → Crew → Edit):
their projects then route as `app.their-domain.com`, and the project whose subdomain is
`@` sits at the domain itself. They point the domain and its wildcard at your server; the
panel adds the blocks to the snippet, and the certificates issue like the others.

Removing a crew member who still owns projects moves them first: **Rigging → Crew → Remove**
offers to hand them to you (or anyone else) and shows what the move changes — new addresses
when the projects leave a tenant's handle or domain, renamed container networks — or why it
cannot happen, before anything is written. A tenant can only receive what a tenant may run:
containers and static sites, built from repos of their own GitHub installation.

## Static sites

For a site that is only files — a Vite build, generated docs, plain HTML — pick the
**static site** runtime. There is no start command, no port and no process: the deploy
script builds as usual (`bun install && bun run build`), and the panel then publishes the
**publish directory** (default `dist`, relative to the working directory — `web/dist` or
`client/dist` when the frontend has a folder of its own) for the harbor
gate to serve under the project's subdomain, compressed. A static site needs the harbor
gate and a subdomain; without one it is published but not reachable.

What is served is a snapshot in `APPS_DIR/<slug>/public`, copied after a successful build
and swapped in whole — never the working tree. Visitors keep the previous version while a
build runs, a failed build changes nothing, and symlinks and dot-files (`.git`, `.env`)
are never published, `.well-known` excepted. Turn on **Single-page app** for client-side
routers: unknown paths are then answered with `index.html`, so a reload on `/about` loads
the app instead of a 404. A build that did not produce the publish directory fails the
deploy, and the log names the built sites it found instead.

The gate sends HTML with `Cache-Control: no-cache` (a 304 when nothing changed, so a
reload always gets the current build) and content-hashed files under `/assets/` or
`/static/` — `index-BxQ3abc1.js` — as `immutable` for a year. A publish keeps the
previous build's hashed files for one more deploy: a page loaded before the deploy
still lazy-loads its chunks by their old names, and finds them.

An existing app can be switched to a static site, or back, without downtime: saving the
runtime changes nothing that is live. The next successful deploy publishes (or starts) the
new thing, moves the route to it, and only then removes what served the project before.
Until that deploy the project page says the change is pending.

`VITE_*` and similar values are baked in at build time, so the project needs **Inject ENV
into the deploy script** on (off by default for tenants). Tenants may use this runtime: a
static site runs none of their code on the server once the build is done.

### An app with its frontend served by the gate

A container (or pm2) app whose server also hands out a built frontend can leave the files
to the gate: **Let the harbor gate serve the build's files**. The publish directory is then
published exactly like a static site's, before the app is restarted, and a `GET` or `HEAD`
for a file that is in the snapshot — `/` and `index.html`, `/assets/…`, `favicon.ico` — is
answered by the gate, compressed and cached as above. Everything else, every other method
included, goes to the app as before: the API, server routes, and the app's own fallback for
client-side routes. An app that has no such fallback (its server is only an API) can tick
**Single-page app** under it: a page load the app answers with a 404 — a reload on
`/tickets` — then gets the build's `index.html`. The app is still asked first, so its own
pages and redirects stand, and an API call keeps its 404 (only a browser asking for HTML
is given the page). Until the first deploy with the option there is no snapshot, nothing
matches, and the app answers everything. Switched off, the app gets everything back at
once and the next deploy removes the snapshot.

Use it only for files anyone may see: the gate does not ask the app, so a login the app
puts in front of its `index.html` no longer applies. A file in the build with the same path
as an app route wins over the route.

## Notifications

Point **Settings → Notifications** at any webhook that accepts a POST — an [ntfy](https://ntfy.sh)
topic gets plain text, Discord and Slack webhook URLs are recognized and get their JSON shape;
the URL is stored encrypted like ENV values. Each event — a deploy that succeeded, one that failed, a crash loop (repeated restarts within a few
minutes — one alert per burst, then a cooldown) — can be switched on or off and can ping: `@channel`, `@here`, `@everyone` or member IDs (Slack `U…`/`S…`, Discord numeric), each sent in the platform's own mention syntax. A routed project's address is added to its messages. By default failures and crash loops are sent and nobody is pinged. Restarts the panel itself causes — deploys,
your own start/stop clicks — never alert, so a restart alert always means something actually broke.
A disk over 90 % full and [backups](#backups) failing or late are events too, sent by default, and so is a
[fleet](#fleet--several-servers-one-panel) server that stops reporting.

## Backups

The panel snapshots its own database via `VACUUM INTO` — safe while it runs — every
`BACKUP_EVERY_HOURS` (default 24) into `BACKUP_DIR` (default `DATA_DIR/backups`), keeping the
`BACKUP_KEEP` newest (default 14). `bun scripts/backup.js [dir] [--keep N]` takes one by hand, or
from cron with `BACKUP_EVERY_HOURS=0`. Either way the panel watches the directory: a failed
backup, or none for twice the interval (two days with the timer off), is the *Backups failing or
late* notification, and the Fleet page and each server's overview show how old the newest is. The snapshots hold every setting and encrypted ENV value but are
useless without the master key, which is deliberately never part of a backup — back the key
file up separately (see Security notes).

## Deploying Skeppa with Skeppa (dogfooding)

Add the panel's own repo as a project with pm2 name `skeppa` (must match `SKEPPA_PM2_NAME`,
default `skeppa`). The panel detects the self-deploy and runs the pm2 reload detached after
the deploy finalizes, so it doesn't kill its own in-flight deploy process.

`bun run build` builds beside what is being served (`web/dist.next`) and then moves the files
in, `index.html` last, keeping the previous build's assets until the next one — so a build in
the running panel's own checkout never takes its page away. Keep that command in the deploy
script; a bare `vite build` empties `web/dist` first.

On an instance whose GitHub App cannot see the Skeppa repo (say, a work install dogfooding
the public release), add it by its public git URL instead — updating is then two clicks:
**↻ Check remote**, then deploy. Start commands are resolved to absolute paths when the pm2
config is written, so a plain `bun server/src/index.js` works even though the pm2 daemon's
boot environment rarely has `~/.bun/bin` on its PATH.

No project ENV is needed and the `.env`-file toggle stays off: whichever checkout the panel
runs from — the original install or `APPS_DIR/skeppa/source` — it reads the same
`~/.skeppa/config` and master-key file. Nothing secret, and no config, lives in the app
directory or the panel's process environment.

## Fleet — several servers, one panel

Run Skeppa on more than one server and one of them can run the others: its **Fleet** page lists
every server, and each one's projects, Engine room, Shipyard and Rigging are worked from there.
The others become *agents* of that *master*. Each keeps its own database, master key, apps and
harbor gate, and goes on running its apps whatever happens to the master.

**Pairing a server.** On the master, **Fleet → + Add a server** names it and shows a one-time
command with a join code, good for ten minutes. On the new agent, in its Skeppa checkout:

```bash
bun scripts/join.js https://deploy.example.com skj_3_…   # the command as the Fleet page shows it
pm2 reload skeppa
```

That spends the code for a long-lived key, written chmod 600 to `agent.key` next to the config
(`AGENT_KEY_FILE` to put it elsewhere), and sets `MASTER_URL` in `~/.skeppa/config`. After the
reload the agent dials the master at `/agent` with that key and keeps the connection up. The
master never needs a way in to the agent, so an agent can sit behind NAT or a firewall that
only lets it out. Nothing has to be added in front of the master either: the same reverse-proxy
block that serves the panel carries `/agent`, as it does `/live`. Use `https` for `MASTER_URL`.
Over plain `http` the key and everything the agent reports travel unencrypted, and both the
join script and the panel warn about it.

**What an agent is from then on.** Its own panel is off: every page and API answers with a 404
naming its master, but for `/api/webhooks`. `AGENT_LOCAL_UI=true` in its config turns the whole
panel back on, for when the master is gone. What the master may do there is a fixed list
(projects, piers, deployments, the Engine room's process actions, the Shipyard, the harbor gate,
notification settings), each call run through the agent's own routes and its own checks, as its
first admin. The crew, the GitHub App and the agent's own account are not on the list, and each
change is logged on the agent as `master: METHOD path` and in the master's Fleet log with who
made it.

**GitHub through the master.** An agent with no GitHub App of its own uses the master's. The
master's webhook hears the pushes and passes them on to every agent whose projects deploy that
repo, holding the latest per branch for one that is offline until it dials in. When an agent
needs to clone, the master hands it a token for that one repository with read access, nothing
wider, and only for a repository on that server's list under its **Pairing → GitHub access**: what
it deployed when it was paired, what an admin moors there from the master, and what is allowed
there by hand. A server cannot add one by saying it deploys it, and its repo listing leaves out
the master's tenants' installations. An agent that has its own App configured uses that instead.

**On the master's pages.** The **Harbor** shows every server's vessels, a section and a map per
server, filterable by server; *Deploy N with new commits* covers them all. Each server has a page
under **Fleet**: an overview of its load, memory, disk and backups and its vessels, its Engine
room, Shipyard and Rigging, its log, and *Pairing*. A Shipyard image can be copied to other
servers (*Copy to…*), and each server builds its own. A server that stops reporting shows what it
last said and turns off whatever would ask it anything.

**Notifications go through one webhook.** An agent with no webhook of its own sends its
notifications through the master's, under its name and by the master's per-event settings, at
most 30 in ten minutes. The master also says when a server has been away for five minutes, and
when it is back.

**Keeping the fleet current.** The Fleet page shows each server's version against the master's.
*Update panel*, and *Update all* across the fleet, deploy each server's own panel project at the
latest commit of its branch, so a server needs Skeppa added as a project of its own for that
([dogfooding](#deploying-skeppa-with-skeppa-dogfooding)). Master and agents also say which
*fleet protocol* they speak. When two panels are far enough apart that they would misunderstand
each other, the Fleet row turns red with *update needed* (or *newer than this panel*). The link
stays up so that an update can still go through it.

**The key, and taking a server out.** Under a server's **Pairing**: *Rotate key* gives a
connected agent a new key over its own connection, with nothing to run on it, and the old key
stops working once the agent has the new one. *New join code* pairs it again from scratch, for a
server that lost its key or a new machine in its place. *Unpair* cuts it off at once. *Remove*
takes it out of the fleet. Neither changes anything on the agent, which keeps running its apps.

**One master per trust zone.** Whoever controls the master controls its agents and can read their
ENV, since deploy logs echo it and the Manifest is edited from there. Servers that must not be
able to reach each other's secrets (yours and your employer's, say) want a master each, not one
fleet.

## Development

```bash
bun install
bun run dev:server        # Hono on :3000
bun run dev:web           # Vite on :5173, proxies /api and /live to VITE_SKEPPA_API (web/.env)
bun test                  # unit tests
bun run test:web          # frontend smoke tests: every view mounted for both roles
```

A `.env` in the repo root is the dev-time config (Bun loads it into the process env, which
overrides `~/.skeppa/config` per key). On Windows, deploy execution (`sh`, pm2) is not
supported — develop the UI/API and run real deploys on Linux.

## Security notes

- ENV values and GitHub App secrets are AES-256-GCM encrypted with the master key; without it the DB leaks nothing. Don't lose it — there is no recovery (it's 64 hex chars: keep a copy in your password manager).
- Keep the master key in a `MASTER_KEY_FILE` (chmod 600, e.g. `~/.skeppa/master.key`) rather than the `MASTER_KEY` env var: the file lives outside the repo, `DATA_DIR` and `APPS_DIR`, never enters the process environment (`pm2 env`, `/proc`, pm2 dumps), and the panel warns at boot if its permissions are loose. **Back it up separately from `data/`** — a backup containing both the DB and the key decrypts everything.
- Decrypted ENV exists only in memory: it is injected through the pm2 CLI's process environment at start/reload and into the deploy script's environment. It is never written into ecosystem files, and `.env` files on disk are a per-project opt-in (written with mode 0600).
- pm2 spawns for apps use a minimal, sanitized environment — the panel's own env (`MASTER_KEY`, tokens) is never inherited by deployed apps.
- Know the boundary: pm2 keeps each process's environment in daemon memory, so anyone with shell access as the panel user can read secrets via `pm2 env`/`pm2 show` — and deployed apps run as that same user. The encryption protects the DB, its backups and the file system at rest; it does not isolate apps from each other or from the panel. If you need that, switch the project's runtime to container — and give code you don't fully trust the restricted network profile.
- Never run `pm2 save` while apps are running (see Quickstart) — the dump file would contain their env in plaintext.
- Webhook payloads are verified with a timing-safe HMAC comparison before processing.
- Clone tokens are short-lived installation tokens, passed per git invocation and never written to `.git/config` or logs.
- The deploy script deliberately runs as shell — that's the product. On the host it runs **as your panel user**; enable the podman build sandbox (`SKEPPA_SANDBOX=podman`) to confine it to a throwaway container that only sees the project's source. Everything else that reaches a shell or path is whitelist-validated.
- The panel binds `127.0.0.1` by default: unreachable from the LAN and from app containers (those you grant host access excepted) — the ways in are the reverse proxy and the machine itself.
- Run the panel as its own non-root user; pm2 runs under the same user.
