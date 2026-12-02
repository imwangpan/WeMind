<script setup lang="ts">
import type { MessageDescriptor } from '@lingui/core'
import { useLingui } from '@lingui/vue'

withDefaults(
  defineProps<{
    index: string
    kicker: MessageDescriptor
    title: MessageDescriptor
    body: MessageDescriptor
    points: MessageDescriptor[]
    note?: MessageDescriptor
    reverse?: boolean
  }>(),
  { reverse: false },
)

const { i18n } = useLingui()

function tr(message: MessageDescriptor) {
  return i18n.value._(message)
}
</script>

<template>
  <section
    class="highlight-act"
    :class="{ 'highlight-act--reverse': reverse }"
    :aria-labelledby="`highlight-${index}`"
  >
    <div class="highlight-copy">
      <p class="highlight-kicker">{{ tr(kicker) }}</p>
      <h2 :id="`highlight-${index}`">{{ tr(title) }}</h2>
      <p class="highlight-body">{{ tr(body) }}</p>

      <ul class="highlight-points">
        <li v-for="point in points" :key="tr(point)">{{ tr(point) }}</li>
      </ul>

      <p v-if="note" class="highlight-note">{{ tr(note) }}</p>
    </div>

    <div class="highlight-visual" aria-hidden="true">
      <slot name="visual" />
    </div>
  </section>
</template>

<style scoped>
.highlight-act {
  display: grid;
  grid-template-columns: minmax(0, 1.06fr) minmax(320px, 0.94fr);
  gap: clamp(40px, 7vw, 96px);
  align-items: center;
  max-width: 1180px;
  margin: 0 auto;
  padding: 76px 24px;
  border-top: 1px solid var(--wm-line);
}

.highlight-act--reverse .highlight-copy {
  order: 2;
}

.highlight-act--reverse .highlight-visual {
  order: 1;
}

.highlight-kicker {
  margin: 0 0 14px;
  color: var(--wm-clay);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.16em;
}

.highlight-copy h2 {
  max-width: 620px;
  margin: 0;
  color: var(--wm-ink);
  font-family: var(--wm-serif);
  font-size: clamp(30px, 3vw, 38px);
  font-weight: 500;
  letter-spacing: -0.03em;
  line-height: 1.18;
  text-wrap: balance;
}

.highlight-body {
  max-width: 560px;
  margin: 20px 0 0;
  color: var(--wm-muted);
  font-size: 15px;
  line-height: 1.85;
}

.highlight-points {
  display: grid;
  gap: 10px;
  margin: 24px 0 0;
  padding: 0;
  list-style: none;
}

.highlight-points li {
  position: relative;
  padding-left: 18px;
  color: var(--wm-ink);
  font-size: 13px;
  line-height: 1.65;
}

.highlight-points li::before {
  position: absolute;
  top: 0.72em;
  left: 0;
  width: 8px;
  height: 1px;
  background: var(--wm-pine);
  content: '';
}

.highlight-note {
  max-width: 560px;
  margin: 24px 0 0;
  padding-top: 16px;
  border-top: 1px solid var(--wm-line);
  color: var(--wm-muted);
  font-size: 11px;
  line-height: 1.75;
  opacity: 0.78;
}

.highlight-visual {
  min-width: 0;
}

@media (max-width: 900px) {
  .highlight-act,
  .highlight-act--reverse {
    grid-template-columns: 1fr;
    gap: 32px;
    padding: 56px 20px;
  }

  .highlight-act--reverse .highlight-copy,
  .highlight-act--reverse .highlight-visual {
    order: initial;
  }

  .highlight-visual {
    margin-top: 4px;
  }
}

@media (max-width: 640px) {
  .highlight-act {
    padding: 44px 20px;
  }

  .highlight-copy h2 {
    font-size: 30px;
  }

  .highlight-body {
    margin-top: 16px;
    font-size: 14px;
  }
}
</style>
