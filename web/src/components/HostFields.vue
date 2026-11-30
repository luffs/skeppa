<template>
  <div class="field">
    <label>More names <span class="soft">(one per line — <span class="mono">name</span>, or <span class="mono">name:folder</span>)</span></label>
    <textarea
      :value="extraHosts"
      class="code"
      rows="2"
      placeholder="client:client"
      @input="$emit('update:extraHosts', $event.target.value)"
    ></textarea>
    <FieldError :errors="errors" name="extra_hosts" />
    <p class="hint">
      Other subdomains for this same {{ staticSite ? 'site' : 'app' }}<template v-if="files">
      — each reads its own folder of the published files first</template>.
      <template v-if="hosts.length && !subdomain">They are routed once the subdomain above is set.</template>
    </p>

    <!-- Folders only mean something where the gate serves files, and are
         only asked for once there is more than one name (or one is set). -->
    <div v-if="files && (hosts.length || hostDir || sharedDir)" class="nested-options">
      <div class="row field-row" style="align-items: flex-start">
        <div style="flex: 1 1 200px">
          <label>Folder for <span class="mono">{{ subdomain || 'the subdomain' }}</span> <span class="soft">(blank = the top)</span></label>
          <input :value="hostDir" class="code" placeholder="admin" @input="$emit('update:hostDir', $event.target.value)" />
          <FieldError :errors="errors" name="host_dir" />
        </div>
        <div style="flex: 1 1 200px">
          <label>Shared folder <span class="soft">(blank = none)</span></label>
          <input :value="sharedDir" class="code" placeholder="shared" @input="$emit('update:sharedDir', $event.target.value)" />
          <FieldError :errors="errors" name="shared_dir" />
        </div>
      </div>
      <p class="hint">
        Folders inside the publish directory — have the build put one there per name. Every name reads the shared
        folder after its own.
      </p>
    </div>

    <ul v-if="rows.length" class="host-list">
      <li v-for="row in rows" :key="row.name" class="hint">
        <a v-if="existing && row.url" :href="row.url" target="_blank" rel="noopener" class="mono">{{ row.url }}</a>
        <span v-else class="mono">{{ row.url || row.name }}</span>
        <template v-if="files"> → <span class="mono">{{ row.dir ? row.dir + '/' : 'the top' }}</span><template v-if="sharedDir">, then <span class="mono">{{ sharedDir }}/</span></template><template v-if="!staticSite">, then the app</template></template>
      </li>
    </ul>
  </div>
</template>

<script>
import FieldError from './FieldError.vue'
import { shipInject } from '../lib/ship.js'
import { routedName } from '../store.js'

// projects.extra_hosts, host_dir and shared_dir: more subdomains for one
// project, and — where the harbor gate serves its files — which folder of the
// published snapshot each one reads (server lib/hosts.js is the authority on
// the format; this only previews lines that read as a name).
export default {
  name: 'HostFields',
  inject: shipInject, // which server (lib/ship.js)
  components: { FieldError },
  props: {
    errors: { type: Object, default: () => ({}) },
    extraHosts: { type: String, default: '' },
    hostDir: { type: String, default: '' },
    sharedDir: { type: String, default: '' },
    subdomain: { type: String, default: '' },
    // The owner's namespace, as in RoutingFields.
    handle: { type: String, default: '' },
    domain: { type: String, default: '' },
    staticSite: { type: Boolean, default: false },
    gateFiles: { type: Boolean, default: false },
    existing: { type: Boolean, default: false },
  },
  emits: ['update:extraHosts', 'update:hostDir', 'update:sharedDir'],
  computed: {
    // The gate answers with files: a static site, or an app's gate files.
    files() {
      return this.staticSite || this.gateFiles
    },
    zone() {
      if (this.domain) return this.domain
      const base = this.ship.live.proxy?.baseDomain ?? ''
      return base ? routedName('', this.handle, base) : ''
    },
    // The lines that read as a name: { name, dir }.
    hosts() {
      return this.extraHosts.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
        const at = line.indexOf(':')
        return {
          name: (at < 0 ? line : line.slice(0, at)).trim().toLowerCase(),
          dir: at < 0 ? '' : line.slice(at + 1).trim().replace(/^\/+|\/+$/g, ''),
        }
      }).filter(h => /^[a-z0-9][a-z0-9-]{0,62}$/.test(h.name))
    },
    rows() {
      return this.hosts.map(h => ({
        ...h,
        url: this.zone && this.subdomain ? `https://${routedName(h.name, '', this.zone)}` : '',
      }))
    },
  },
}
</script>

<style scoped>
.host-list { list-style: none; margin: 8px 0 0; padding: 0; }
.host-list li { margin-top: 2px; }
</style>
