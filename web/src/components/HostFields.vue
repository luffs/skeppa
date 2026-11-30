<template>
  <div class="field">
    <label>More names <span class="soft">(other subdomains for this same {{ staticSite ? 'site' : 'app' }})</span></label>

    <div v-if="rows.length || folders" class="host-rows">
      <!-- The project's own name, only to give it a folder next to the others. -->
      <div v-if="folders" class="host-row">
        <span class="host-name mono" :title="mainHost">{{ mainHost }}</span>
        <span class="host-reads">reads</span>
        <div class="input-affix affix-head host-dir">
          <span class="input-affix-head mono" :title="prefix">{{ prefix }}</span>
          <input
            :value="hostDir"
            class="code"
            placeholder="(the top)"
            aria-label="Folder for the subdomain"
            @input="$emit('update:hostDir', $event.target.value)"
          />
        </div>
        <span class="host-end"></span>
      </div>

      <div v-for="(row, i) in rows" :key="i" class="host-row">
        <div class="input-affix host-name">
          <input :value="row.name" class="code" placeholder="client" aria-label="Subdomain" @input="edit(i, 'name', $event.target.value)" />
          <span v-if="zone" class="input-affix-tail mono" :title="zone">.{{ zone }}</span>
        </div>
        <template v-if="files">
          <span class="host-reads">reads</span>
          <div class="input-affix affix-head host-dir">
            <span class="input-affix-head mono" :title="prefix">{{ prefix }}</span>
            <input :value="row.dir" class="code" placeholder="(the top)" aria-label="Folder" @input="edit(i, 'dir', $event.target.value)" />
          </div>
        </template>
        <button type="button" class="link-button host-end" @click="remove(i)">Remove</button>
      </div>
    </div>
    <button type="button" class="link-button" @click="add">+ Add a name</button>
    <FieldError :errors="errors" name="extra_hosts" />
    <FieldError :errors="errors" name="host_dir" />

    <template v-if="folders">
      <div class="host-row host-shared">
        <span class="host-name">Then, for every name</span>
        <span class="host-reads">reads</span>
        <div class="input-affix affix-head host-dir">
          <span class="input-affix-head mono" :title="prefix">{{ prefix }}</span>
          <input
            :value="sharedDir"
            class="code"
            placeholder="(nothing shared)"
            aria-label="Shared folder"
            @input="$emit('update:sharedDir', $event.target.value)"
          />
        </div>
        <span class="host-end"></span>
      </div>
      <FieldError :errors="errors" name="shared_dir" />
      <p v-if="doubled" class="hint warn">
        ⚠ Folders are counted from inside <span class="mono">{{ prefix }}</span> already — write
        <span class="mono">{{ doubled.better || 'the folder alone' }}</span>, not <span class="mono">{{ doubled.dir }}</span>.
      </p>
      <p class="hint">
        The build puts a folder per name inside the publish directory (<span class="mono">{{ prefix }}</span>). A name
        answers with its own folder first<template v-if="sharedDir">, then <span class="mono">{{ prefix }}{{ sharedDir }}/</span></template><template
        v-if="!staticSite">, and the app gets what is in neither</template>.
      </p>
    </template>
    <p v-else-if="rows.length" class="hint">
      <template v-if="!subdomain">Routed once the subdomain above is set. </template>Every name goes to the same app.
    </p>
  </div>
</template>

<script>
import FieldError from './FieldError.vue'
import { shipInject } from '../lib/ship.js'
import { routedName } from '../store.js'

const parse = text => String(text ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
  const at = line.indexOf(':')
  return at < 0 ? { name: line, dir: '' } : { name: line.slice(0, at).trim(), dir: line.slice(at + 1).trim() }
})
// A row with nothing in it yet is the form's, not the project's.
const format = rows => rows.filter(r => r.name.trim() || r.dir.trim())
  .map(r => (r.dir.trim() ? `${r.name.trim()}:${r.dir.trim()}` : r.name.trim())).join('\n')

// projects.extra_hosts, host_dir and shared_dir: more subdomains for one
// project, and — where the harbor gate serves its files — which folder of the
// published snapshot each one reads. A row per name; the stored text (one
// `name` or `name:folder` per line, server lib/hosts.js) is what is emitted.
// Every folder field carries the publish directory in front of it, because
// that is where the folder is: inside it, not beside it.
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
    publishDir: { type: String, default: '' },
    // The owner's namespace, as in RoutingFields.
    handle: { type: String, default: '' },
    domain: { type: String, default: '' },
    staticSite: { type: Boolean, default: false },
    gateFiles: { type: Boolean, default: false },
    existing: { type: Boolean, default: false },
  },
  emits: ['update:extraHosts', 'update:hostDir', 'update:sharedDir'],
  data() {
    return { rows: parse(this.extraHosts) }
  },
  watch: {
    // The parent's text is the truth (a save re-seeds it normalized), unless
    // it is only what these rows just said.
    extraHosts(text) {
      if (text !== format(this.rows)) this.rows = parse(text)
    },
  },
  computed: {
    // The gate answers with files: a static site, or an app's gate files.
    files() {
      return this.staticSite || this.gateFiles
    },
    // Folders are asked for once there is more than one name, or one is set.
    folders() {
      return this.files && (this.rows.length > 0 || Boolean(this.hostDir) || Boolean(this.sharedDir))
    },
    zone() {
      if (this.domain) return this.domain
      const base = this.ship.live.proxy?.baseDomain ?? ''
      return base ? routedName('', this.handle, base) : ''
    },
    mainHost() {
      if (!this.subdomain) return 'the subdomain above'
      return this.zone ? routedName(this.subdomain, '', this.zone) : this.subdomain
    },
    // What stands in front of every folder: the publish directory.
    prefix() {
      const dir = this.publishDir.trim().replace(/^(\.\/)+/, '').replace(/^\/+|\/+$/g, '')
      return dir ? `${dir}/` : './'
    },
    // A folder written from the repository's top instead of from inside the
    // publish directory: { dir, better } for the first one.
    doubled() {
      if (this.prefix === './') return null
      const dir = [this.hostDir, ...this.rows.map(r => r.dir), this.sharedDir]
        .map(d => d.trim().replace(/^\/+/, '')).find(d => `${d}/`.startsWith(this.prefix))
      return dir ? { dir, better: dir.slice(this.prefix.length).replace(/\/+$/, '') } : null
    },
  },
  methods: {
    emitRows() {
      this.$emit('update:extraHosts', format(this.rows))
    },
    edit(i, key, value) {
      this.rows[i][key] = value
      this.emitRows()
    },
    add() {
      this.rows.push({ name: '', dir: '' })
    },
    remove(i) {
      this.rows.splice(i, 1)
      this.emitRows()
    },
  },
}
</script>

<style scoped>
.host-rows { margin-bottom: 6px; }
.host-row { display: flex; align-items: center; gap: 10px; margin-top: 8px; flex-wrap: wrap; }
.host-name { flex: 3 1 220px; min-width: 0; }
span.host-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }
.host-reads { flex: 0 0 auto; color: var(--dim); font-size: 13px; }
.host-dir { flex: 2 1 180px; }
.host-end { flex: 0 0 60px; text-align: right; }
.host-shared { margin-top: 14px; }
.host-shared .host-name { color: var(--dim); }
.input-affix.affix-head > input { border-radius: 0 7px 7px 0; }
.input-affix-head {
  display: flex; align-items: center; flex: 0 1 auto; min-width: 0; max-width: 55%; padding: 0 10px;
  border: 1px solid var(--field-border); border-right: 0; border-radius: 7px 0 0 7px;
  background: var(--gray-tint); color: var(--dim);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
</style>
