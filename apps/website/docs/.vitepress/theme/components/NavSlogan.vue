<script setup lang="ts">
import { Trans } from '@lingui/vue/macro'
</script>

<template>
  <p class="nav-slogan"><Trans>你的 AI 大脑，在微信上随时可达。</Trans></p>
</template>

<style scoped>
.nav-slogan {
  display: none;
  max-width: 230px;
  margin: 0 18px 0 10px;
  overflow: hidden;
  color: var(--wm-muted);
  font-family: var(--wm-serif);
  font-size: 12px;
  letter-spacing: 0.01em;
  opacity: 0.82;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (min-width: 1200px) {
  .nav-slogan {
    display: block;
  }
}
</style>
