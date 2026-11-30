<template>
  <div :class="embedded ? 'embedded-view narrow-embedded' : 'container narrow'">
    <!-- Another server's page, run through the fleet (lib/ship.js); a tab of
         its server page when embedded, which has the heading and the banner. -->
    <template v-if="!embedded">
      <router-link v-if="ship.node" to="/fleet" class="mono" style="font-size: 12px; color: var(--dim)">← back to the fleet</router-link>
      <ShipOffline />
    </template>
    <h1 v-if="!embedded" style="margin-bottom: 22px">Rigging <span v-if="ship.node" class="chip blue">on {{ ship.name }}</span></h1>
    <p v-if="ship.node" class="hint" :style="embedded ? 'margin-top: 14px' : 'margin-top: -12px'">
      That server's harbor gate and notifications. It deploys from GitHub with this panel's GitHub App, lent one
      repository at a time; its crew, Google sign-in and a GitHub App of its own are set on its own panel
      (<span class="mono">AGENT_LOCAL_UI=true</span> in its config).
    </p>

    <CollapseSection v-if="!ship.node" title="Crew">
      <template #meta>
        <span class="chip">{{ users.length }} aboard</span>
      </template>

      <p class="hint" style="font-size: 13.5px">
        Admins run the panel; tenants moor and deploy their own container projects only.
        A tenant's handle namespaces their networks and their subdomains; a domain of their own
        routes their projects there instead (their DNS, your system Caddy). The GitHub
        login links their installation of the app, so they see their own repos in the picker.
        Changing a password signs that user out everywhere else; removing a member ends their
        sessions immediately.
      </p>

      <div class="crew-rows">
        <div v-for="u in users" :key="u.id" class="crew-member">
          <div class="crew-row">
            <span class="crew-name">{{ u.username }}</span>
            <span class="chip" :class="u.role === 'admin' ? 'green' : ''">{{ u.role }}</span>
            <span v-if="u.handle" class="mono" style="font-size: 12px; color: var(--dim)">@{{ u.handle }}</span>
            <span v-if="u.domain" class="mono" style="font-size: 12px; color: var(--dim)">{{ u.domain }}</span>
            <span v-if="u.github_login" class="mono" style="font-size: 12px; color: var(--dim)">gh:{{ u.github_login }}</span>
            <span v-if="isSelf(u)" class="chip blue">you</span>
            <span class="crew-since">aboard since {{ shortDate(u.created_at) }}</span>
            <span class="spacer"></span>
            <button class="secondary small" :disabled="crewBusy" @click="toggleEdit(u)">
              {{ editFor === u.id ? 'Cancel' : 'Edit' }}
            </button>
            <button class="secondary small" :disabled="crewBusy" @click="togglePassword(u)">
              {{ passwordFor === u.id ? 'Cancel' : 'Password' }}
            </button>
            <button v-if="!isSelf(u)" class="danger small" :disabled="crewBusy" @click="removeUser(u)">
              {{ moveFor === u.id ? 'Cancel' : 'Remove' }}
            </button>
          </div>
          <div v-if="passwordFor === u.id" class="row crew-pass">
            <input
              v-model="newPassword"
              type="password"
              autocomplete="new-password"
              placeholder="new password (min 8 characters)"
              style="flex: 1 1 200px; width: auto"
              @keyup.enter="savePassword(u)"
            />
            <button class="small" :disabled="crewBusy" @click="savePassword(u)">Set password</button>
          </div>
          <div v-if="editFor === u.id" class="row crew-pass">
            <select v-model="editUser.role" class="code" style="flex: 0 0 auto; width: auto">
              <option value="tenant">tenant</option>
              <option value="admin">admin</option>
            </select>
            <input
              v-if="editUser.role === 'tenant'"
              v-model="editUser.handle"
              placeholder="handle (a-z, 0-9, -)"
              class="code"
              style="flex: 1 1 120px; width: auto"
            />
            <input
              v-if="editUser.role === 'tenant'"
              v-model="editUser.domain"
              placeholder="own domain (optional)"
              class="code"
              style="flex: 1 1 160px; width: auto"
            />
            <input
              v-model="editUser.github_login"
              placeholder="GitHub login (optional)"
              :title="editUser.role === 'tenant' ? 'The repositories they may moor: their installations\' only' : 'Whose repositories are listed first when mooring — the GitHub App\'s owner when empty'"
              class="code"
              style="flex: 1 1 140px; width: auto"
            />
            <button class="small" :disabled="crewBusy" @click="saveUser(u)">Save</button>
          </div>
          <!-- Removing someone who still owns projects: move them first. The plan
               says what would change, or why the move cannot happen, before anything does. -->
          <div v-if="moveFor === u.id" class="crew-move">
            <p class="hint" style="margin-top: 0">
              {{ u.username }} owns {{ ownedBy(u).length }} project{{ ownedBy(u).length === 1 ? '' : 's' }}
              ({{ ownedBy(u).map(p => p.name).join(', ') }}). Move {{ ownedBy(u).length === 1 ? 'it' : 'them' }}
              to someone else, and {{ u.username }} is removed.
            </p>
            <div class="row">
              <select v-model="moveTo" class="code" style="flex: 1 1 180px; width: auto" @change="loadMovePlan(u)">
                <option v-for="t in users.filter(t => t.id !== u.id)" :key="t.id" :value="t.id">
                  {{ t.username }}{{ isSelf(t) ? ' (you)' : '' }} — {{ t.role }}
                </option>
              </select>
              <button
                class="danger small"
                :disabled="crewBusy || movePlanBusy || !movePlan || movePlan.blockers.length > 0"
                @click="moveAndRemove(u)"
              >
                Move {{ ownedBy(u).length === 1 ? 'it' : 'them' }} and remove {{ u.username }}
              </button>
            </div>
            <p v-if="movePlanBusy" class="hint">Checking what the move changes…</p>
            <p v-else-if="movePlanError" class="error">{{ movePlanError }}</p>
            <ul v-else-if="movePlan" class="move-plan">
              <li v-for="b in movePlan.blockers" :key="'b' + b.project + b.reason" class="error">
                <strong>{{ b.project }}</strong> {{ b.reason }}
              </li>
              <li v-for="ch in movePlan.changes" :key="'c' + ch.project + ch.kind">
                <template v-if="ch.kind === 'address'">
                  <strong>{{ ch.project }}</strong> moves from <span class="mono">{{ ch.before }}</span> to
                  <span class="mono">{{ ch.after }}</span>
                </template>
                <template v-else-if="ch.kind === 'pier'">
                  <strong>{{ ch.project }}</strong> leaves the pier “{{ ch.before }}”, which stays behind
                </template>
                <template v-else>
                  <strong>{{ ch.project }}</strong>: its container networks become
                  <span class="mono">{{ ch.after || 'none' }}</span> on its next deploy
                </template>
              </li>
              <li v-if="!movePlan.blockers.length && !movePlan.changes.length" class="hint">
                Nothing else changes — same addresses, same networks.
              </li>
            </ul>
          </div>
        </div>
      </div>

      <form @submit.prevent="addUser">
        <label style="margin-top: 20px">Add crew member</label>
        <div class="row">
          <input
            v-model="newUser.username"
            placeholder="username"
            autocomplete="off"
            style="flex: 1 1 140px; width: auto"
          />
          <input
            v-model="newUser.password"
            type="password"
            autocomplete="new-password"
            placeholder="password (min 8 characters)"
            style="flex: 1 1 200px; width: auto"
          />
          <select v-model="newUser.role" class="code" style="flex: 0 0 auto; width: auto">
            <option value="tenant">tenant</option>
            <option value="admin">admin</option>
          </select>
          <input
            v-if="newUser.role === 'tenant'"
            v-model="newUser.handle"
            placeholder="handle (a-z, 0-9, -)"
            class="code"
            style="flex: 1 1 120px; width: auto"
          />
          <input
            v-if="newUser.role === 'tenant'"
            v-model="newUser.domain"
            placeholder="own domain (optional)"
            class="code"
            style="flex: 1 1 160px; width: auto"
          />
          <input
            v-model="newUser.github_login"
            placeholder="GitHub login (optional)"
            :title="newUser.role === 'tenant' ? 'The repositories they may moor: their installations\' only' : 'Whose repositories are listed first when mooring — the GitHub App\'s owner when empty'"
            class="code"
            style="flex: 1 1 140px; width: auto"
          />
          <button :disabled="crewBusy">{{ crewBusy ? 'Working…' : 'Add' }}</button>
        </div>
      </form>

      <p v-if="crewError" class="error">{{ crewError }}</p>
      <p v-if="crewMessage" class="hint">{{ crewMessage }}</p>
    </CollapseSection>

    <CollapseSection v-if="!ship.node" title="GitHub App">
      <template #meta>
        <span v-if="status.has_private_key && status.has_webhook_secret" class="chip green">configured</span>
      </template>

      <p class="hint" style="font-size: 13.5px">
        Skeppa needs a GitHub App for repo access, clone tokens and push webhooks. Let Skeppa
        create it: GitHub shows the app pre-filled — webhook URL, permissions and events already
        set — and once you confirm, the credentials land here by themselves. Finish by installing
        the app on the repos you want to deploy when GitHub offers it.
      </p>

      <div class="row">
        <input
          v-model="manifestOrg"
          class="code"
          placeholder="organization (blank = your account)"
          style="flex: 1 1 220px; width: auto"
        />
        <button :disabled="creating" @click="createGithubApp">
          {{ creating ? 'Off to GitHub…' : 'Create GitHub App →' }}
        </button>
      </div>
      <p v-if="installUrl" class="hint">
        App created ✔ — <a :href="installUrl" style="color: var(--accent)">install it on GitHub</a>,
        picking the repos to deploy, and you land back here.
      </p>

      <p class="hint" style="font-size: 13.5px; margin-top: 18px">
        Or create the app yourself (GitHub → Settings → Developer settings → GitHub Apps:
        <strong>Contents: read</strong>, <strong>Metadata: read</strong>, the <strong>push</strong>
        event, webhook URL <span class="mono" style="font-size: 12.5px">{{ webhookUrl }}</span>)
        and paste its credentials:
      </p>

      <label>App ID</label>
      <input v-model="form.github_app_id" class="code" placeholder="123456" />

      <label style="display: flex; align-items: center; gap: 8px">
        Private key (PEM)
        <span v-if="status.has_private_key" class="chip green" style="font-size: 10px; padding: 2px 9px">configured</span>
      </label>
      <textarea
          v-model="form.github_private_key"
          class="code"
          rows="5"
          :placeholder="status.has_private_key ? '(unchanged — paste to replace)' : '-----BEGIN RSA PRIVATE KEY-----'"
      ></textarea>

      <label style="display: flex; align-items: center; gap: 8px">
        Webhook secret
        <span v-if="status.has_webhook_secret" class="chip green" style="font-size: 10px; padding: 2px 9px">configured</span>
      </label>
      <input
          v-model="form.github_webhook_secret"
          class="code"
          type="password"
          :placeholder="status.has_webhook_secret ? '(unchanged — enter to replace)' : 'a long random string'"
      />

      <p v-if="error" class="error">{{ error }}</p>
      <p v-if="message" class="hint">{{ message }}</p>
      <div class="row" style="margin-top: 20px">
        <button :disabled="busy" @click="save">{{ busy ? 'Saving…' : 'Save' }}</button>
        <button class="secondary" :disabled="busy" @click="test">Test connection</button>
      </div>

      <template v-if="status.has_private_key">
        <label style="margin-top: 26px">Recent webhook deliveries</label>
        <p class="hint" style="font-size: 13.5px">
          GitHub's log of what it sent to the webhook URL — the first place to look when a push
          does not start a voyage. Redeliver resends one after you fix the cause.
        </p>
        <p v-if="deliveriesError" class="error">{{ deliveriesError }}</p>
        <p v-else-if="!deliveries.length" class="hint">
          {{ deliveriesBusy ? 'Loading…' : 'No deliveries yet — GitHub sends one for every push to a repo the app is installed on.' }}
        </p>
        <div v-else class="crew-rows" style="margin-top: 0">
          <div v-for="d in deliveries" :key="d.id" class="crew-row">
            <span class="dot" :class="deliveryOk(d) ? 'green' : 'red'"></span>
            <span class="mono" style="font-size: 13px">{{ d.event }}{{ d.action ? ':' + d.action : '' }}</span>
            <span class="hint">{{ d.status_code }} · {{ d.status }}</span>
            <span v-if="d.redelivery" class="chip">redelivery</span>
            <span class="spacer"></span>
            <span class="hint">{{ timeAgo(d.delivered_at) }}</span>
            <button class="secondary small" :disabled="redelivering === d.id" @click="redeliver(d)">
              {{ redelivering === d.id ? 'Sending…' : 'Redeliver' }}
            </button>
          </div>
        </div>
        <div class="row" style="margin-top: 10px">
          <button class="secondary small" :disabled="deliveriesBusy" @click="loadDeliveries">
            {{ deliveriesBusy ? 'Loading…' : 'Refresh' }}
          </button>
        </div>
      </template>
    </CollapseSection>

    <CollapseSection v-if="!ship.node" title="Google sign-in">
      <template #meta>
        <span v-if="status.firebase_config" class="chip green">configured</span>
      </template>

      <p class="hint" style="font-size: 13.5px">
        Lets crew members board with their Google account via Firebase. Create a Firebase project
        with the <strong>Google</strong> sign-in provider enabled, add a web app, and paste its
        <span class="mono" style="font-size: 12.5px">firebaseConfig</span> snippet below. A signed-in
        Google account is matched by email: the crew member's <strong>username must be their Google
        email address</strong>. The config is public by design — it contains no secrets.
      </p>

      <label>Firebase web config</label>
      <textarea
        v-model="fbText"
        class="code"
        rows="8"
        placeholder='{
  "apiKey": "AIza…",
  "authDomain": "my-project.firebaseapp.com",
  "projectId": "my-project",
  "appId": "1:1234567890:web:abc123"
}'
      ></textarea>

      <p v-if="fbError" class="error">{{ fbError }}</p>
      <p v-if="fbMessage" class="hint">{{ fbMessage }}</p>
      <div class="row" style="margin-top: 20px">
        <button :disabled="fbBusy" @click="saveFirebase">{{ fbBusy ? 'Saving…' : 'Save' }}</button>
        <button v-if="status.firebase_config" class="danger" :disabled="fbBusy" @click="removeFirebase">Disable</button>
      </div>
    </CollapseSection>

    <CollapseSection title="Harbor gate">
      <template #meta>
        <span v-if="gate && gate.last_error" class="chip red">error</span>
        <span v-else-if="gate && gate.base_domain && gate.process_status === 'online'" class="chip green">
          routing {{ gate.routes.length }}
        </span>
        <span v-else-if="gate && gate.base_domain" class="chip amber">not running</span>
      </template>

      <p class="hint" style="font-size: 13.5px">
        Routes each project's subdomain to its port through a panel-owned Caddy instance
        (<span class="mono" style="font-size: 12.5px">skeppa-proxy</span> in the Engine room).
        Set a subdomain and port per project under its Rigging tab; the routed port is injected
        into the app as <span class="mono" style="font-size: 12.5px">PORT</span>. Requires the
        <span class="mono" style="font-size: 12.5px">caddy</span> binary on the panel user's PATH.
      </p>

      <label>Base domain</label>
      <input v-model="gateForm.base_domain" class="code" placeholder="apps.example.com" />

      <div class="row field-row">
        <div style="flex: 1 1 140px">
          <label>Listen port</label>
          <input v-model="gateForm.http_port" class="code" placeholder="8100" />
        </div>
        <div style="flex: 1 1 140px">
          <label>Admin port</label>
          <input v-model="gateForm.admin_port" class="code" placeholder="2020" />
        </div>
      </div>
      <p class="hint">
        The admin port must differ from 2019 — the system Caddy already uses it.
      </p>

      <template v-if="gate && gate.base_domain">
        <label style="margin-top: 20px">One-time setup for the system Caddy (ask the server admin)</label>
        <textarea class="code" readonly rows="3" :value="adminSnippet" @focus="$event.target.select()"></textarea>
        <p class="hint">
          Each wildcard block needs its own certificate — with DNS-01 they issue automatically; or add
          <span class="mono" style="font-size: 12.5px">tls { on_demand }</span> to the block. A tenant's
          own domain appears here once one of their projects routes: they point its DNS at this server,
          and its certificate is issued like the others.
        </p>

        <label style="margin-top: 20px">Routes</label>
        <p v-if="!gate.routes.length" class="hint">
          None yet — set a subdomain and port on a project's Rigging tab.
        </p>
        <div v-else class="crew-rows" style="margin-top: 0">
          <div v-for="r in gate.routes" :key="r.project_id" class="crew-row">
            <a :href="`https://${r.host}`" target="_blank" rel="noopener" class="mono" style="font-size: 13px">{{ r.host }}</a>
            <span v-if="r.more_hosts?.length" class="soft" :title="r.more_hosts.join('\n')">+{{ r.more_hosts.length }}</span>
            <span class="hint">→ {{ r.static ? 'published files' : `${r.files ? 'build files, then ' : ''}localhost:${r.port}` }}</span>
            <span class="spacer"></span>
            <span v-if="r.owner_role === 'tenant'" class="chip">{{ r.owner }}</span>
            <RouterLink :to="`/projects/${r.project_id}`" class="hint">{{ r.name }}</RouterLink>
          </div>
        </div>

        <p class="hint" style="margin-top: 12px">
          <template v-if="!gate.caddy_available">⚠ caddy binary not found on PATH.</template>
          <template v-else-if="gate.process_status">proxy process: {{ gate.process_status }}<template
            v-if="gate.caddy_version"> · caddy {{ gate.caddy_version }}</template></template>
          <template v-else>proxy process not started yet — Apply will start it.</template>
        </p>
      </template>

      <p v-if="gate && gate.caddy_available && !gate.forwarded_headers" class="hint">
        ⚠ The gate's Caddy is {{ gate.caddy_version ? `${gate.caddy_version}, older than 2.6.3` : 'of an unknown version' }}, so it
        cannot be told to trust only the system Caddy in front of it: apps see every request as plain
        <span class="mono">http</span> from <span class="mono">127.0.0.1</span> (no Secure cookies by scheme, no client
        addresses) — or, before 2.5, forwarded headers from anyone who reaches the gate's port. Upgrade the
        <span class="mono">caddy</span> binary on the panel user's PATH (2.6.3 or later) and press Apply.
      </p>
      <p v-if="gate && gate.last_error" class="error">{{ gate.last_error }}</p>
      <p v-if="gateError" class="error">{{ gateError }}</p>
      <p v-if="gateMessage" class="hint">{{ gateMessage }}</p>
      <div class="row" style="margin-top: 20px">
        <button :disabled="gateBusy" @click="saveGate">{{ gateBusy ? 'Working…' : 'Save & apply' }}</button>
        <button v-if="gate && gate.base_domain" class="secondary" :disabled="gateBusy" @click="applyGate">
          Apply now
        </button>
      </div>
    </CollapseSection>

    <CollapseSection title="Notifications">
      <template #meta>
        <span v-if="status?.has_notify_url" class="chip green">on · {{ status.notify_url_host }}</span>
      </template>

      <p class="hint" style="font-size: 13.5px">
        One webhook gets a POST for the events ticked below — so the panel tells
        you instead of waiting to be looked at — with the project's address when
        it is routed. An
        <a href="https://ntfy.sh" target="_blank" rel="noopener">ntfy</a> topic URL
        receives plain text; Discord and Slack webhook URLs are recognized and
        get their JSON shape.
      </p>
      <!-- One webhook for the whole fleet (server nodes/answers.js notify). -->
      <p v-if="ship.node" class="hint" style="font-size: 13.5px">
        <template v-if="status?.has_notify_url">This server sends its notifications to the webhook set here.</template>
        <template v-else>
          With no webhook here, {{ ship.name }}'s notifications go out through this panel's own, named
          <span class="mono">{{ ship.name }}:</span>, by the events ticked on this panel's Rigging — the ticks below
          only matter once it has a webhook of its own.
        </template>
      </p>
      <p v-else-if="fleetNames.length" class="hint" style="font-size: 13.5px">
        Servers of the fleet without a webhook of their own ({{ fleetNames.join(', ') }}) send theirs through this one,
        named, by the events ticked here.
      </p>

      <label>Webhook URL</label>
      <input
        v-model="notifyForm.url"
        class="code"
        :placeholder="status?.has_notify_url
          ? `configured (${status.notify_url_host}) — paste a new URL to replace it`
          : 'https://ntfy.sh/my-secret-topic'"
      />
      <p class="hint">Stored encrypted, like ENV values — the URL is a credential and is never shown again.</p>

      <label>Events</label>
      <ul class="notify-events">
        <li v-for="ev in notifyEventList" :key="ev.key" :class="{ off: !notifyForm.events[ev.key].send }">
          <label class="check-label">
            <input v-model="notifyForm.events[ev.key].send" type="checkbox" />
            <span>
              <span class="notify-name">{{ ev.label }}</span>
              <span class="notify-sample mono">{{ ev.sample }}</span>
            </span>
          </label>
          <button
            type="button"
            class="notify-ping"
            :class="{ on: notifyForm.events[ev.key].ping && notifyForm.events[ev.key].send }"
            :disabled="!notifyForm.events[ev.key].send"
            :aria-pressed="notifyForm.events[ev.key].ping ? 'true' : 'false'"
            :title="notifyForm.events[ev.key].ping ? 'Mentions the people below — click to stop' : 'Mention the people below'"
            @click="notifyForm.events[ev.key].ping = !notifyForm.events[ev.key].ping"
          >
            @ ping
          </button>
        </li>
      </ul>

      <label>Who a ping reaches</label>
      <input v-model="notifyForm.mention" class="code" placeholder="@channel" />
      <p class="hint">
        <span class="mono">@channel</span>, <span class="mono">@here</span>, <span class="mono">@everyone</span>
        or member IDs, separated by spaces. In Slack: a profile's ⋮ → Copy member ID. A plain name like
        <span class="mono">@rasmus</span> does not ping from a webhook.
      </p>

      <p v-if="notifyError" class="error">{{ notifyError }}</p>
      <p v-if="notifyMessage" class="hint">{{ notifyMessage }}</p>
      <div class="row" style="margin-top: 20px">
        <button :disabled="notifyBusy" @click="saveNotify">{{ notifyBusy ? 'Working…' : 'Save' }}</button>
        <button class="secondary" :disabled="notifyBusy || !status?.has_notify_url" @click="testNotify">
          Send test
        </button>
        <button v-if="status?.has_notify_url" class="secondary" :disabled="notifyBusy" @click="turnOffNotify">
          Turn off
        </button>
      </div>
    </CollapseSection>

    <!-- An admin's own account: a tenant has an Account page for it instead. -->
    <CollapseSection v-if="!ship.node" title="Your account">
      <template #meta><span class="mono">{{ me?.username }}</span></template>
      <AccountFields :identity="false" />
    </CollapseSection>
  </div>
</template>

<script>
import { shipProvider } from '../lib/ship.js'
import { confirmDialog } from '../lib/dialog.js'
import { store } from '../store.js'
import { timeAgo } from '../lib/format.js'
import CollapseSection from '../components/CollapseSection.vue'
import AccountFields from '../components/AccountFields.vue'
import ShipOffline from '../components/ShipOffline.vue'

// The events the server knows (lib/notify.js NOTIFY_EVENTS), in form order.
const NOTIFY_EVENT_LIST = [
  { key: 'deploy_success', label: 'Deploy succeeded', sample: '✔ Deployed blog @ cafebab — Add a contact page' },
  { key: 'deploy_failed', label: 'Deploy failed', sample: '✖ Deploy of blog @ cafebab failed (exit 1)' },
  { key: 'restart_burst', label: 'Restart burst', sample: '⚠ blog restarted 3 times in the last 10 minutes' },
  { key: 'node_offline', label: 'Fleet server offline', sample: '⚠ jobb-ci has not reported for 5 minutes' },
  { key: 'disk_full', label: 'Disk nearly full', sample: '⚠ Disk 92% full — 8.1 GB free of 100.0 GB' },
  { key: 'backup', label: 'Backups failing or late', sample: '⚠ No database backup for 3 days — the last is from 2026-11-22 03:10 UTC' },
]
// A fresh, editable copy of the server's per-event flags (all off until loaded).
const notifyEventsFrom = events => Object.fromEntries(NOTIFY_EVENT_LIST.map(({ key }) => [key, {
  send: Boolean(events?.[key]?.send),
  ping: Boolean(events?.[key]?.ping),
}]))

export default {
  name: 'SettingsView',
  mixins: [shipProvider], // this panel's Rigging, or a fleet server's
  components: { CollapseSection, AccountFields, ShipOffline },
  data() {
    return {
      status: { github_app_id: null, has_private_key: false, has_webhook_secret: false },
      form: { github_app_id: '', github_private_key: '', github_webhook_secret: '' },
      busy: false,
      error: '',
      message: '',
      manifestOrg: '',
      creating: false,
      installUrl: '',
      deliveries: [],
      deliveriesBusy: false,
      deliveriesError: '',
      redelivering: null,
      newUser: { username: '', password: '', role: 'tenant', handle: '', domain: '', github_login: '' },
      editFor: null,
      editUser: { role: 'tenant', handle: '', domain: '', github_login: '' },
      passwordFor: null,
      moveFor: null, // the user being removed whose projects need a new owner
      moveTo: null,
      movePlan: null,
      movePlanBusy: false,
      movePlanError: '',
      newPassword: '',
      crewBusy: false,
      crewError: '',
      crewMessage: '',
      fbText: '',
      fbBusy: false,
      fbError: '',
      fbMessage: '',
      gate: null,
      gateForm: { base_domain: '', http_port: '8100', admin_port: '2020' },
      notifyForm: { url: '', mention: '', events: notifyEventsFrom(null) },
      notifyEventList: NOTIFY_EVENT_LIST,
      notifyBusy: false,
      notifyError: '',
      notifyMessage: '',
      gateBusy: false,
      gateError: '',
      gateMessage: '',
    }
  },
  computed: {
    me() {
      return store.user
    },
    // The fleet's paired servers, by name, for the notifications hint.
    fleetNames() {
      return Object.values(store.live.nodes ?? {}).filter(n => n.paired).map(n => n.name).sort((a, b) => a.localeCompare(b))
    },
    webhookUrl() {
      return `${location.origin}/api/webhooks/github`
    },
    // Mirrored from the server's LiveState over the WebSocket, so adds and
    // removals from any session show up without refetching.
    users() {
      return Object.values(store.live.users ?? {}).sort((a, b) => a.username.localeCompare(b.username))
    },
    adminSnippet() {
      const base = this.gateForm.base_domain || 'apps.example.com'
      const port = this.gateForm.http_port || 8100
      // One extra one-label wildcard per tenant namespace that actually
      // routes something — each block gets its own DNS-01 cert. A tenant's
      // own domain is its wildcard, plus the apex when a project sits there;
      // the base domain itself, when an admin's project does.
      const infos = Object.values(this.ship.live.projects ?? {}).map(p => p.info)
      const baseApex = infos.some(i => i?.subdomain === '@' && i.owner_role !== 'tenant')
      const routed = infos.filter(i => i?.subdomain && i.owner_role === 'tenant')
      const handles = [...new Set(routed.filter(i => !i.owner_domain && i.owner_handle).map(i => i.owner_handle))].sort()
      const domains = [...new Set(routed.filter(i => i.owner_domain)
        .flatMap(i => [`*.${i.owner_domain}`, ...(i.subdomain === '@' ? [i.owner_domain] : [])]))].sort()
      return [...(baseApex ? [base] : []), `*.${base}`, ...handles.map(h => `*.${h}.${base}`), ...domains]
        .map(host => `${host} {\n    reverse_proxy 127.0.0.1:${port}\n}`)
        .join('\n')
    },
  },
  watch: {
    'ship.online'(online) {
      if (online) Promise.all([this.load(), this.loadGate()]).catch(() => {})
    },
  },
  async created() {
    // Returning from GitHub: app created (?code=&state=) or app installed
    // (?setup_action=). Strip the query first so a refresh can't replay it.
    // (Never on a fleet server's Rigging: GitHub returns to this panel's own.)
    const { code, state, setup_action: setupAction } = this.ship.node ? {} : this.$route.query
    if (code || setupAction) this.$router.replace({ path: '/settings' })
    if (code && state) await this.completeManifest(String(code), String(state))
    // A fleet server away has nothing to answer: its sections wait for it
    // (ShipOffline says so), and load when it is back.
    if (!this.ship.online) return
    await Promise.all([this.load(), this.loadGate()])
    if (this.status.has_private_key && !this.ship.node) this.loadDeliveries()
    if (setupAction) await this.test()
  },
  methods: {
    async load() {
      this.status = await this.ship.api.get('/api/settings')
      // the webhook URL is write-only — the form never holds the stored value
      this.form.github_app_id = this.status.github_app_id ?? ''
      this.fbText = this.status.firebase_config ? JSON.stringify(this.status.firebase_config, null, 2) : ''
      this.notifyForm.events = notifyEventsFrom(this.status.notify_events)
      this.notifyForm.mention = this.status.notify_mention ?? ''
    },
    async save() {
      this.busy = true
      this.error = ''
      this.message = ''
      try {
        const payload = { github_app_id: this.form.github_app_id }
        if (this.form.github_private_key.trim()) payload.github_private_key = this.form.github_private_key
        if (this.form.github_webhook_secret.trim()) payload.github_webhook_secret = this.form.github_webhook_secret
        await this.ship.api.put('/api/settings', payload)
        this.form.github_private_key = ''
        this.form.github_webhook_secret = ''
        await this.load()
        this.message = 'Saved ✔'
      } catch (err) {
        this.error = err.message
      } finally {
        this.busy = false
      }
    },
    async test() {
      this.busy = true
      this.error = ''
      this.message = ''
      try {
        const repos = await this.ship.api.get('/api/github/repos')
        this.message = `Connection OK — the app can access ${repos.length} repositori${repos.length === 1 ? 'y' : 'es'}.`
      } catch (err) {
        this.error = err.message
      } finally {
        this.busy = false
      }
    },

    async createGithubApp() {
      if (
        this.status.has_private_key &&
        !(await confirmDialog('A GitHub App is already configured — creating a new one replaces its credentials here. Continue?', { confirmLabel: 'Replace' }))
      ) {
        return
      }
      this.creating = true
      this.error = ''
      this.message = ''
      try {
        const { action, manifest } = await this.ship.api.post('/api/github/manifest', {
          origin: location.origin,
          organization: this.manifestOrg.trim() || undefined,
        })
        // GitHub's manifest flow expects a top-level form POST, so build one
        // and leave the page; GitHub redirects back here with ?code=&state=.
        const form = document.createElement('form')
        form.method = 'post'
        form.action = action
        const field = document.createElement('input')
        field.type = 'hidden'
        field.name = 'manifest'
        field.value = JSON.stringify(manifest)
        form.appendChild(field)
        document.body.appendChild(form)
        form.submit()
      } catch (err) {
        this.error = err.message
        this.creating = false
      }
    },
    async completeManifest(code, state) {
      this.busy = true
      this.error = ''
      this.message = ''
      try {
        const res = await this.ship.api.post('/api/github/manifest/convert', { code, state })
        this.installUrl = res.install_url
        this.message = `GitHub App created and credentials saved ✔ (app id ${res.app_id})`
      } catch (err) {
        this.error = err.message
      } finally {
        this.busy = false
      }
    },

    timeAgo,
    deliveryOk(d) {
      return d.status === 'OK' || (d.status_code >= 200 && d.status_code < 300)
    },
    async loadDeliveries() {
      this.deliveriesBusy = true
      this.deliveriesError = ''
      try {
        this.deliveries = await this.ship.api.get('/api/github/webhook-deliveries')
      } catch (err) {
        this.deliveries = []
        this.deliveriesError = err.message
      } finally {
        this.deliveriesBusy = false
      }
    },
    async redeliver(d) {
      this.redelivering = d.id
      this.deliveriesError = ''
      try {
        await this.ship.api.post(`/api/github/webhook-deliveries/${d.id}/redeliver`)
        this.message = 'Redelivery requested ✔ — give GitHub a few seconds, then refresh the list.'
        await this.loadDeliveries()
      } catch (err) {
        this.deliveriesError = err.message
      } finally {
        this.redelivering = null
      }
    },

    async saveNotify() {
      this.notifyBusy = true
      this.notifyError = ''
      this.notifyMessage = ''
      try {
        const url = this.notifyForm.url.trim()
        if (!url && !this.status?.has_notify_url) {
          this.notifyError = 'Paste a webhook URL — or use Turn off.'
          return
        }
        // An empty box keeps the stored URL: it is write-only, so the form
        // never holds it, and saving the events must not need it pasted again.
        const body = { notify_events: this.notifyForm.events, notify_mention: this.notifyForm.mention }
        if (url) body.notify_url = url
        await this.ship.api.put('/api/settings', body)
        // Mirror what the server stored rather than refetching every unrelated
        // setting — the mention comes back normalized, so read it back.
        const fresh = await this.ship.api.get('/api/settings')
        this.status.has_notify_url = fresh.has_notify_url
        this.status.notify_url_host = fresh.notify_url_host
        this.notifyForm.events = notifyEventsFrom(fresh.notify_events)
        this.notifyForm.mention = fresh.notify_mention ?? ''
        this.notifyForm.url = '' // write-only: the box empties once saved
        this.notifyMessage = 'Saved ✔'
      } catch (err) {
        this.notifyError = err.message
      } finally {
        this.notifyBusy = false
      }
    },
    async turnOffNotify() {
      this.notifyBusy = true
      this.notifyError = ''
      this.notifyMessage = ''
      try {
        await this.ship.api.put('/api/settings', { notify_url: null })
        this.status.has_notify_url = false
        this.status.notify_url_host = ''
        this.notifyMessage = 'Notifications off.'
      } catch (err) {
        this.notifyError = err.message
      } finally {
        this.notifyBusy = false
      }
    },
    async testNotify() {
      this.notifyBusy = true
      this.notifyError = ''
      this.notifyMessage = ''
      try {
        await this.ship.api.post('/api/settings/notify/test')
        this.notifyMessage = 'Test sent — check the other end.'
      } catch (err) {
        this.notifyError = `Test failed: ${err.message}`
      } finally {
        this.notifyBusy = false
      }
    },
    async loadGate() {
      this.gate = await this.ship.api.get('/api/proxy')
      this.gateForm = {
        base_domain: this.gate.base_domain ?? '',
        http_port: String(this.gate.http_port),
        admin_port: String(this.gate.admin_port),
      }
    },
    async saveGate() {
      this.gateBusy = true
      this.gateError = ''
      this.gateMessage = ''
      try {
        this.gate = await this.ship.api.put('/api/proxy', {
          base_domain: this.gateForm.base_domain,
          http_port: Number(this.gateForm.http_port),
          admin_port: Number(this.gateForm.admin_port),
        })
        // The base domain also lives in LiveState — the server pushes that
        // change, so app links elsewhere update on their own.
        this.gateMessage = this.gate.base_domain
          ? (this.gate.last_error ? 'Saved — but applying failed, see the error above.' : 'Saved & applied ✔')
          : 'Harbor gate disabled.'
      } catch (err) {
        this.gateError = this.describeError(err)
      } finally {
        this.gateBusy = false
      }
    },
    async applyGate() {
      this.gateBusy = true
      this.gateError = ''
      this.gateMessage = ''
      try {
        this.gate = await this.ship.api.post('/api/proxy/apply')
        this.gateMessage = 'Applied ✔'
      } catch (err) {
        this.gateError = err.message
        await this.loadGate().catch(() => {})
      } finally {
        this.gateBusy = false
      }
    },

    // The Firebase console hands out a JS object literal, not JSON — accept
    // both by quoting bare keys and dropping trailing commas before parsing.
    parseFirebaseConfig(text) {
      const start = text.indexOf('{')
      const end = text.lastIndexOf('}')
      if (start === -1 || end <= start) throw new Error('paste the firebaseConfig object from the Firebase console')
      const objText = text.slice(start, end + 1)
      try {
        return JSON.parse(objText)
      } catch {
        const jsonish = objText
          .replace(/([,{]\s*)([A-Za-z_][A-Za-z0-9_]*)\s*:/g, '$1"$2":')
          .replace(/,\s*}/g, '}')
        try {
          return JSON.parse(jsonish)
        } catch {
          throw new Error('could not parse the config — paste the firebaseConfig object as shown in the Firebase console')
        }
      }
    },
    async saveFirebase() {
      this.fbBusy = true
      this.fbError = ''
      this.fbMessage = ''
      try {
        const firebase_config = this.parseFirebaseConfig(this.fbText)
        await this.ship.api.put('/api/settings', { firebase_config })
        await this.load()
        this.fbMessage = 'Saved ✔ — Google sign-in is available on the login page.'
      } catch (err) {
        this.fbError = err.message
      } finally {
        this.fbBusy = false
      }
    },
    async removeFirebase() {
      this.fbBusy = true
      this.fbError = ''
      this.fbMessage = ''
      try {
        await this.ship.api.put('/api/settings', { firebase_config: null })
        await this.load()
        this.fbMessage = 'Google sign-in disabled.'
      } catch (err) {
        this.fbError = err.message
      } finally {
        this.fbBusy = false
      }
    },

    isSelf(user) {
      return user.username === store.user?.username
    },
    shortDate(iso) {
      return String(iso ?? '').slice(0, 10)
    },
    describeError(err) {
      if (!err.fields) return err.message
      return Object.entries(err.fields)
        .map(([field, msg]) => `${field}: ${msg}`)
        .join(' — ')
    },
    async addUser() {
      this.crewBusy = true
      this.crewError = ''
      this.crewMessage = ''
      try {
        const user = await this.ship.api.post('/api/users', this.newUser)
        this.newUser = { username: '', password: '', role: 'tenant', handle: '', domain: '', github_login: '' }
        this.crewMessage = `Welcome aboard, ${user.username} ✔`
      } catch (err) {
        this.crewError = this.describeError(err)
      } finally {
        this.crewBusy = false
      }
    },
    toggleEdit(user) {
      this.editFor = this.editFor === user.id ? null : user.id
      this.editUser = { role: user.role, handle: user.handle ?? '', domain: user.domain ?? '', github_login: user.github_login ?? '' }
      this.crewError = ''
      this.crewMessage = ''
    },
    async saveUser(user) {
      this.crewBusy = true
      this.crewError = ''
      this.crewMessage = ''
      try {
        await this.ship.api.put(`/api/users/${user.id}`, this.editUser)
        this.editFor = null
        this.crewMessage = `${user.username} updated ✔`
      } catch (err) {
        this.crewError = this.describeError(err)
      } finally {
        this.crewBusy = false
      }
    },
    togglePassword(user) {
      this.passwordFor = this.passwordFor === user.id ? null : user.id
      this.newPassword = ''
      this.crewError = ''
      this.crewMessage = ''
    },
    async savePassword(user) {
      this.crewBusy = true
      this.crewError = ''
      this.crewMessage = ''
      try {
        await this.ship.api.put(`/api/users/${user.id}/password`, { password: this.newPassword })
        this.passwordFor = null
        this.newPassword = ''
        this.crewMessage = `Password changed for ${user.username} ✔`
      } catch (err) {
        this.crewError = this.describeError(err)
      } finally {
        this.crewBusy = false
      }
    },
    // From the live mirror: an admin sees every fleet.
    ownedBy(user) {
      return Object.values(this.ship.live.projects ?? {}).map(p => p.info).filter(i => i?.owner_id === user.id)
    },
    async loadMovePlan(user) {
      this.movePlan = null
      this.movePlanError = ''
      if (this.moveTo == null) return
      this.movePlanBusy = true
      const asked = this.moveTo
      try {
        const plan = await this.ship.api.get(`/api/users/${user.id}/reassign?to=${asked}`)
        if (this.moveFor === user.id && this.moveTo === asked) this.movePlan = plan // not a stale answer
      } catch (err) {
        this.movePlanError = this.describeError(err)
      } finally {
        this.movePlanBusy = false
      }
    },
    async moveAndRemove(user) {
      this.crewBusy = true
      this.crewError = ''
      this.crewMessage = ''
      const target = this.users.find(t => t.id === this.moveTo)
      try {
        const { moved } = await this.ship.api.post(`/api/users/${user.id}/reassign`, { to: this.moveTo })
        await this.ship.api.del(`/api/users/${user.id}`)
        this.moveFor = null
        this.crewMessage = `${moved} project${moved === 1 ? '' : 's'} moved to ${target?.username ?? 'their new owner'} — ${user.username} has gone ashore.`
      } catch (err) {
        // A move that went through stays; the plan shows what is left to do.
        this.crewError = err.blockers
          ? err.blockers.map(b => `${b.project} ${b.reason}`).join(' — ')
          : this.describeError(err)
        await this.loadMovePlan(user)
      } finally {
        this.crewBusy = false
      }
    },
    async removeUser(user) {
      if (this.moveFor === user.id) {
        this.moveFor = null
        return
      }
      // Someone who still owns projects is removed by moving them first —
      // to you, unless you pick someone else.
      if (this.ownedBy(user).length) {
        this.editFor = null
        this.passwordFor = null
        this.crewError = ''
        this.crewMessage = ''
        this.moveFor = user.id
        this.moveTo = store.user?.id !== user.id ? store.user?.id ?? null : null
        await this.loadMovePlan(user)
        return
      }
      if (!(await confirmDialog(`Remove ${user.username} from the crew? Their sessions end immediately.`, { confirmLabel: 'Remove', danger: true }))) return
      this.crewBusy = true
      this.crewError = ''
      this.crewMessage = ''
      try {
        await this.ship.api.del(`/api/users/${user.id}`)
        this.crewMessage = `${user.username} has gone ashore.`
      } catch (err) {
        this.crewError = this.describeError(err)
      } finally {
        this.crewBusy = false
      }
    },
  },
}
</script>

<style scoped>
/* One row per event: what it is and what it says on the left, whether it
   pings on the right — one bordered list, so the three read as a set. */
.notify-events {
  list-style: none;
  margin: 0;
  padding: 0;
  border: 1px solid var(--line);
  border-radius: 7px;
}
.notify-events li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--line-soft);
}
.notify-events li:last-child { border-bottom: none; }
.notify-events .check-label { margin: 0; align-items: flex-start; min-width: 0; }
.notify-events .check-label input { margin-top: 3px; }
.notify-name { display: block; }
.notify-sample {
  display: block;
  margin-top: 2px;
  font-size: 12px;
  color: var(--dim);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.notify-events li.off .notify-name,
.notify-events li.off .notify-sample { opacity: 0.55; }

.notify-ping {
  flex: none;
  padding: 3px 10px;
  font-family: var(--mono);
  font-size: 12px;
  font-weight: 600;
  border-radius: 999px;
  background: transparent;
  color: var(--dim);
  border: 1px solid var(--line);
}
.notify-ping:hover:not(:disabled) { background: var(--hover-tint); }
.notify-ping.on {
  background: var(--amber-tint);
  color: var(--amber);
  border-color: transparent;
}
.notify-ping.on:hover:not(:disabled) { background: var(--amber-tint); filter: brightness(1.1); }
.notify-ping:disabled { opacity: 0.35; cursor: default; }
.notify-ping:disabled:hover { background: transparent; }
</style>
