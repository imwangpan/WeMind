<script setup lang="ts">
import { Trans } from '@lingui/vue/macro'
import { computed } from 'vue'
import { useLocale } from '../composables/useLocale'

const { current } = useLocale()
const me = computed(() => (current.value === 'en' ? 'Me' : '我'))
</script>

<template>
  <div class="task-board">
    <div class="task-chat">
      <span class="chat-avatar">{{ me }}</span>
      <p><Trans>先把这份文档整理一下，顺便查下最新的接入方式。</Trans></p>
    </div>
    <p class="task-receipt"><Trans>收到。已交给后台 #12，微信这边继续聊。</Trans></p>

    <div class="task-list">
      <div class="task-row">
        <span class="task-id">#12</span>
        <span class="task-name"><Trans>整理文档</Trans></span>
        <span class="task-state task-state--run"><Trans>运行中</Trans></span>
      </div>
      <div class="task-row">
        <span class="task-id">#13</span>
        <span class="task-name"><Trans>查资料</Trans></span>
        <span class="task-state task-state--wait"><Trans>等你回复</Trans></span>
      </div>
      <div class="task-row">
        <span class="task-id">#14</span>
        <span class="task-name"><Trans>生成报告</Trans></span>
        <span class="task-state"><Trans>已完成</Trans></span>
      </div>
    </div>

    <p class="card-note"><Trans>一次派几个，进度、回复、结束都在微信里。</Trans></p>
  </div>
</template>

<style scoped>
.task-board {
  max-width: 480px;
  padding: 24px 26px 22px;
  border: 1px solid var(--wm-line);
  background:
    linear-gradient(155deg, rgba(231, 237, 223, 0.5), transparent 58%), rgba(255, 253, 248, 0.74);
  box-shadow: 12px 18px 0 rgba(216, 205, 187, 0.22);
}

.task-chat {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}

.chat-avatar {
  display: grid;
  flex: 0 0 26px;
  width: 26px;
  height: 26px;
  place-items: center;
  border-radius: 50%;
  background: var(--wm-pine);
  color: var(--wm-surface);
  font-size: 10px;
}

.task-chat p {
  margin: 0;
  padding: 10px 12px;
  border-radius: 2px 10px 10px 10px;
  background: var(--wm-sage);
  color: var(--wm-ink);
  font-size: 12px;
  line-height: 1.7;
}

.task-receipt {
  margin: 12px 0 0 36px;
  color: var(--wm-muted);
  font-size: 11px;
  line-height: 1.7;
}

.task-list {
  margin-top: 18px;
  border-top: 1px solid var(--wm-line);
}

.task-row {
  display: grid;
  grid-template-columns: 34px minmax(0, 1fr) auto;
  align-items: center;
  gap: 10px;
  padding: 11px 0;
  border-bottom: 1px solid rgba(216, 205, 187, 0.7);
}

.task-id {
  color: var(--wm-clay);
  font-family: var(--wm-mono);
  font-size: 10px;
}

.task-name {
  color: var(--wm-ink);
  font-size: 12px;
}

.task-state {
  color: var(--wm-muted);
  font-size: 10px;
}

.task-state--run {
  color: var(--wm-pine);
}

.task-state--wait {
  color: var(--wm-clay);
}

.task-state::before {
  display: inline-block;
  width: 5px;
  height: 5px;
  margin-right: 4px;
  border-radius: 50%;
  background: currentColor;
  vertical-align: 1px;
  content: '';
}

.card-note {
  margin: 16px 0 0;
  color: var(--wm-muted);
  font-size: 11px;
  line-height: 1.7;
}

@media (max-width: 900px) {
  .task-board {
    box-shadow: none;
  }
}
</style>
