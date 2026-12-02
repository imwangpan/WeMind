<script setup lang="ts">
import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import { Trans } from '@lingui/vue/macro'
import { useLingui } from '@lingui/vue'
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'

interface MoreItem {
  title: MessageDescriptor
  desc: MessageDescriptor
}

const { i18n } = useLingui()
const track = ref<HTMLElement | null>(null)
const paused = ref(false)
const reducedMotion = ref(false)
let timer: number | undefined
let motionQuery: MediaQueryList | undefined
let setWidth = 0
let cardStep = 0

const items: MoreItem[] = [
  {
    title: msg`长回复自动成文件`,
    desc: msg`超过 1500 字自动转 Markdown 文件发回微信。`,
  },
  {
    title: msg`微信指令 20+ 条`,
    desc: msg`会话、任务、Agent、工作区，在聊天里直接管。`,
  },
  {
    title: msg`会话随时恢复`,
    desc: msg`列表、恢复、重命名、删除，重启后接着聊。`,
  },
  {
    title: msg`任务可回复、续跑、停止`,
    desc: msg`派出去的任务，进度、补充、结束都在微信里。`,
  },
  {
    title: msg`图片文件视频语音双向`,
    desc: msg`收进来落到本机，发出去走附件或图片语法。`,
  },
  {
    title: msg`自定义 Agent 接入`,
    desc: msg`agent spec / probe / add，不用等 WeMind 发版。`,
  },
  {
    title: msg`附件敏感路径拦截`,
    desc: msg`UNC、NTFS 数据流、敏感文件、大小上限都先拦。`,
  },
  {
    title: msg`多账号独立目录`,
    desc: msg`每个微信号独立会话、任务、媒体和工作区。`,
  },
  {
    title: msg`开机自启`,
    desc: msg`PM2、systemd、launchd 或 Windows 计划任务。`,
  },
  {
    title: msg`MIT 开源`,
    desc: msg`代码可查、可改、可自己部署，不锁在云端。`,
  },
]

const previousLabel = msg`上一项`
const nextLabel = msg`下一项`

function tr(message: MessageDescriptor) {
  return i18n.value._(message)
}

const loopItems = computed(() => [...items, ...items, ...items])

function measure() {
  const el = track.value
  if (!el) return false
  const cards = el.querySelectorAll<HTMLElement>('.more-card')
  if (cards.length < items.length * 2) return false
  const first = cards[0]
  setWidth = cards[items.length].offsetLeft - first.offsetLeft
  cardStep = cards[1].offsetLeft - first.offsetLeft
  return setWidth > 0 && cardStep > 0
}

function normalize() {
  const el = track.value
  if (!el || !setWidth) return
  if (el.scrollLeft < setWidth - 4) {
    el.scrollTo({ left: el.scrollLeft + setWidth, behavior: 'auto' })
  } else if (el.scrollLeft >= setWidth * 2 - 4) {
    el.scrollTo({ left: el.scrollLeft - setWidth, behavior: 'auto' })
  }
}

function scrollByCard(direction: number) {
  const el = track.value
  if (!el || !measure()) return
  normalize()
  el.scrollBy({
    left: direction * cardStep,
    behavior: reducedMotion.value ? 'auto' : 'smooth',
  })
}

function centerTrack() {
  const el = track.value
  if (!el || !measure()) return
  el.scrollTo({ left: setWidth, behavior: 'auto' })
}

function onResize() {
  const el = track.value
  if (!el || !setWidth) return
  const index = Math.round((el.scrollLeft - setWidth) / cardStep)
  if (!measure()) return
  el.scrollTo({ left: setWidth + index * cardStep, behavior: 'auto' })
}

onMounted(async () => {
  motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
  reducedMotion.value = motionQuery.matches
  await nextTick()
  centerTrack()
  window.addEventListener('resize', onResize)
  if (reducedMotion.value) return

  timer = window.setInterval(() => {
    if (!paused.value) scrollByCard(1)
  }, 4500)
})

onBeforeUnmount(() => {
  if (timer) window.clearInterval(timer)
  window.removeEventListener('resize', onResize)
})
</script>

<template>
  <section
    class="more"
    aria-labelledby="more-title"
    @mouseenter="paused = true"
    @mouseleave="paused = false"
    @focusin="paused = true"
    @focusout="paused = false"
  >
    <div class="more-head">
      <div>
        <p class="section-kicker">MORE</p>
        <h2 id="more-title"><Trans>还有这些，顺手就好</Trans></h2>
      </div>
      <div class="more-controls">
        <button type="button" :aria-label="i18n._(previousLabel)" @click="scrollByCard(-1)">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </button>
        <button type="button" :aria-label="i18n._(nextLabel)" @click="scrollByCard(1)">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M9 18l6-6-6-6" />
          </svg>
        </button>
      </div>
    </div>

    <div ref="track" class="more-track">
      <article
        v-for="(item, index) in loopItems"
        :key="index"
        class="more-card"
        :aria-hidden="index < items.length || index >= items.length * 2 ? 'true' : undefined"
      >
        <h3>{{ tr(item.title) }}</h3>
        <p class="more-desc">{{ tr(item.desc) }}</p>
      </article>
    </div>
  </section>
</template>

<style scoped>
.more {
  max-width: 1180px;
  margin: 0 auto;
  padding: 28px 24px 64px;
  border-top: 1px solid var(--wm-line);
}

.more-head {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 20px;
}

.section-kicker {
  margin: 0;
  color: var(--wm-clay);
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.16em;
}

.more-head h2 {
  margin: 6px 0 0;
  color: var(--wm-ink);
  font-family: var(--wm-serif);
  font-size: 24px;
  font-weight: 500;
  letter-spacing: -0.02em;
}

.more-controls {
  display: flex;
  flex: none;
  gap: 6px;
}

.more-controls button {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border: 1px solid var(--wm-line);
  border-radius: 50%;
  padding: 0;
  background: transparent;
  color: var(--wm-muted);
  line-height: 0;
  cursor: pointer;
}

.more-controls button svg {
  width: 16px;
  height: 16px;
  fill: none;
  stroke: currentColor;
  stroke-linecap: round;
  stroke-linejoin: round;
  stroke-width: 1.6;
}

.more-controls button:hover {
  border-color: var(--wm-pine);
  color: var(--wm-pine);
}

.more-track {
  display: flex;
  gap: 12px;
  margin-top: 22px;
  padding: 8px 4px 12px;
  overflow-x: auto;
  scrollbar-width: none;
  scroll-snap-type: x mandatory;
}

.more-track::-webkit-scrollbar {
  display: none;
}

.more-card {
  display: flex;
  flex: 0 0 clamp(240px, 26vw, 300px);
  min-height: 154px;
  flex-direction: column;
  padding: 20px;
  border: 1px solid var(--wm-line);
  border-radius: 12px;
  background: #fffaf0;
  scroll-snap-align: start;
  transition:
    box-shadow 180ms ease,
    transform 180ms ease;
}

.more-card:hover {
  box-shadow: 0 12px 24px rgba(38, 48, 43, 0.12);
  transform: translateY(-2px);
}

.more-card h3 {
  margin: 0;
  color: var(--wm-ink);
  font-family: var(--wm-serif);
  font-size: 19px;
  font-weight: 500;
  letter-spacing: -0.02em;
}

.more-desc {
  display: -webkit-box;
  margin: 8px 0 0;
  overflow: hidden;
  color: var(--wm-muted);
  font-size: 12px;
  line-height: 1.65;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

@media (prefers-reduced-motion: reduce) {
  .more-card {
    transition: none;
  }
}

@media (max-width: 640px) {
  .more {
    padding: 24px 20px 48px;
  }

  .more-head {
    align-items: center;
  }

  .more-head h2 {
    font-size: 22px;
  }

  .more-card {
    flex-basis: 82%;
    min-height: 148px;
  }
}
</style>
