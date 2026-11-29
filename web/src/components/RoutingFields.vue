<template>
  <div>
    <!-- Top-aligned: each field has its own hint under it. -->
    <div class="row field-row" style="align-items: flex-start">
      <div style="flex: 3 1 260px">
        <label>Subdomain <span class="soft" v-if="!existing">(optional)</span></label>
        <!-- The namespace rides after the field, so '@' reads as the domain itself. -->
        <div class="input-affix">
          <input
            :value="subdomain"
            class="code"
            placeholder="myapp"
            @input="$emit('update:subdomain', $event.target.value)"
          />
          <span v-if="zone" class="input-affix-tail mono" :title="zone">.{{ zone }}</span>
        </div>
        <FieldError :errors="errors" name="subdomain" />
        <p class="hint" v-if="!baseDomain && !domain">Set a base domain under Rigging → Harbor gate to route the app.</p>
        <p class="hint" v-else-if="apexAllowed"><span class="mono">@</span> for {{ zone }} itself.</p>
      </div>
      <div v-if="!staticSite" style="flex: 1 1 120px">
        <label>App port <span class="soft" v-if="port === '' || port == null">(blank = auto)</span></label>
        <input
          :value="port"
          class="code"
          placeholder="auto"
          @input="$emit('update:port', $event.target.value)"
        />
        <FieldError :errors="errors" name="port" />
        <p class="hint">The app gets it as <span class="mono">PORT</span>.</p>
      </div>
    </div>

    <p class="hint" v-if="routedUrl">
      <!-- Only linkable once the project exists; before that nothing is deployed there. -->
      <a v-if="existing" :href="routedUrl" target="_blank" rel="noopener" class="mono">{{ routedUrl }}</a>
      <span v-else class="mono">{{ routedUrl }}</span>
      <template v-if="staticSite"> → the published files</template>
      <template v-else-if="port"> → <template v-if="gateFiles">build files, then </template><span class="mono">:{{ port }}</span></template>
      <template v-else> → a port assigned on save</template>
    </p>
    <p class="hint" v-if="staticSite && !subdomain">
      A static site is only reachable through its subdomain — without one it is published but not served.
    </p>
  </div>
</template>

<script>
import FieldError from './FieldError.vue'
import { shipInject } from '../lib/ship.js'
import { routedName } from '../store.js'

// Subdomain + port with the harbor gate preview. Shared by the new-project
// form and the Rigging tab; the base domain rides along in LiveState, so the
// preview needs no request of its own.
export default {
  name: 'RoutingFields',
  inject: shipInject, // which server (lib/ship.js)
  components: { FieldError },
  props: {
    // The server's field errors, each shown under its field (FieldError).
    errors: { type: Object, default: () => ({}) },
    subdomain: { type: String, default: '' },
    // The owner's namespace: tenant projects route as subdomain.handle.base —
    // or subdomain.<domain> (and the domain itself for '@') when the tenant
    // has a domain of their own.
    handle: { type: String, default: '' },
    domain: { type: String, default: '' },
    port: { type: [String, Number], default: '' },
    // Static runtime: the gate serves files, so there is no port to set.
    staticSite: { type: Boolean, default: false },
    // An app whose build output the gate answers with first.
    gateFiles: { type: Boolean, default: false },
    existing: { type: Boolean, default: false },
  },
  emits: ['update:subdomain', 'update:port'],
  computed: {
    baseDomain() {
      return this.ship.live.proxy?.baseDomain ?? ''
    },
    // What a subdomain goes in front of: the tenant's own domain, their
    // handle under the base domain, or the base domain itself.
    zone() {
      if (this.domain) return this.domain
      if (!this.baseDomain) return ''
      return routedName('', this.handle, this.baseDomain)
    },
    // A handle has no root of its own to give (routes/projects.js).
    apexAllowed() {
      return Boolean(this.zone) && (Boolean(this.domain) || !this.handle)
    },
    routedUrl() {
      if (!this.subdomain || !this.zone) return ''
      return `https://${routedName(this.subdomain, '', this.zone)}`
    },
  },
}
</script>
