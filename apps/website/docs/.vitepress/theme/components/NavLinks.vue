<script setup lang="ts">
import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import { useLingui } from '@lingui/vue'
import { computed } from 'vue'
import { VPLink } from 'vitepress/theme-without-fonts'
import { useLocale } from '../composables/useLocale'

withDefaults(defineProps<{ mobile?: boolean }>(), { mobile: false })

const { i18n } = useLingui()
const { current } = useLocale()

interface NavLink {
  label: MessageDescriptor
  path: string
  external?: boolean
}

const links = computed<NavLink[]>(() => {
  const locale = current.value
  return [
    {
      label: msg`快速开始`,
      path: locale === 'en' ? '/en/guide/getting-started' : '/guide/getting-started',
    },
    {
      label: msg`接入 Agent`,
      path: locale === 'en' ? '/en/guide/agents' : '/agents/',
    },
    {
      label: msg`参考`,
      path: locale === 'en' ? '/en/guide/commands' : '/reference/',
    },
    { label: msg`FAQ`, path: locale === 'en' ? '/en/guide/faq' : '/faq/' },
    {
      label: msg`GitHub`,
      path: 'https://github.com/imwangpan/WeMind',
      external: true,
    },
  ]
})

function href(link: NavLink) {
  return link.path
}
</script>

<template>
  <nav class="nav-links" :class="{ 'nav-links--mobile': mobile }">
    <VPLink v-for="link in links" :key="href(link)" :href="href(link)">
      {{ i18n._(link.label) }}
    </VPLink>
  </nav>
</template>

<style scoped>
.nav-links {
  display: none;
}

@media (min-width: 960px) {
  .nav-links {
    display: flex;
    align-items: center;
    gap: 20px;
    margin-right: 2px;
  }

  .nav-links a {
    color: var(--wm-ink);
    font-size: 14px;
    line-height: 1.4;
    text-decoration: none;
    white-space: nowrap;
  }

  .nav-links a:hover {
    color: var(--wm-pine);
  }
}

.nav-links--mobile {
  display: flex;
  flex-direction: column;
  gap: 0;
  margin: 0 0 12px;
}

.nav-links--mobile a {
  display: flex;
  min-height: 44px;
  align-items: center;
  border-top: 1px solid var(--wm-line);
  color: var(--wm-ink);
  font-size: 14px;
  text-decoration: none;
}

.nav-links--mobile a:last-child {
  border-bottom: 1px solid var(--wm-line);
}
</style>
