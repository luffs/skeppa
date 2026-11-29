<template>
  <div class="field">
    <label>Publish directory <span class="soft">(blank = the working directory)</span></label>
    <input :value="modelValue" class="code" placeholder="dist" @input="$emit('update:modelValue', $event.target.value)" />
    <FieldError :errors="errors" name="publish_dir" />
    <p class="hint">Where the build puts its files.</p>
  </div>
</template>

<script>
import FieldError from './FieldError.vue'

// Where the build puts the files the harbor gate serves: a static site's
// whole site (Runtime), or an app's built files (Routing, gate files).
export default {
  name: 'PublishDirField',
  components: { FieldError },
  props: {
    modelValue: { type: String, default: 'dist' },
    errors: { type: Object, default: () => ({}) },
  },
  emits: ['update:modelValue'],
}
</script>
