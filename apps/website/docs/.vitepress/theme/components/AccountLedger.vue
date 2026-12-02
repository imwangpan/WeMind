<script setup lang="ts">
import { Trans } from '@lingui/vue/macro'
import { computed } from 'vue'
import { useLocale } from '../composables/useLocale'

const { current } = useLocale()
const workAvatar = computed(() => (current.value === 'en' ? 'W' : '工'))
const lifeAvatar = computed(() => (current.value === 'en' ? 'L' : '生'))
</script>

<template>
  <div class="account-card">
    <div class="account-head">
      <span class="account-title"><Trans>两个微信号</Trans></span>
      <span class="account-mark">WeMind</span>
    </div>

    <div class="account-row">
      <span class="account-avatar">{{ workAvatar }}</span>
      <span class="account-name"><Trans>工作号</Trans></span>
      <span class="account-agent">Claude Code</span>
      <span class="account-status"><Trans>在线</Trans></span>
    </div>
    <div class="account-row">
      <span class="account-avatar account-avatar--clay">{{ lifeAvatar }}</span>
      <span class="account-name"><Trans>生活号</Trans></span>
      <span class="account-agent">Codex</span>
      <span class="account-status"><Trans>在线</Trans></span>
    </div>

    <div class="message-types" aria-hidden="true">
      <span><Trans>文字</Trans></span>
      <span><Trans>图片</Trans></span>
      <span><Trans>文件</Trans></span>
      <span><Trans>视频</Trans></span>
      <span><Trans>语音</Trans></span>
    </div>

    <p class="card-note"><Trans>各自收消息，各自回复；互不打扰。</Trans></p>
  </div>
</template>

<style scoped>
.account-card {
  max-width: 480px;
  margin-left: auto;
  padding: 24px 26px 22px;
  border: 1px solid var(--wm-line);
  background: rgba(255, 253, 248, 0.74);
  box-shadow: 12px 18px 0 rgba(216, 205, 187, 0.22);
  transform: rotate(-0.6deg);
}

.account-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 16px;
  padding-bottom: 16px;
  border-bottom: 1px solid var(--wm-line);
}

.account-title {
  color: var(--wm-ink);
  font-family: var(--wm-serif);
  font-size: 22px;
}

.account-mark {
  color: var(--wm-clay);
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.14em;
}

.account-row {
  display: grid;
  grid-template-columns: 28px minmax(0, 1fr) minmax(0, 1.1fr) auto;
  align-items: center;
  gap: 10px;
  padding: 14px 0;
  border-bottom: 1px solid rgba(216, 205, 187, 0.7);
}

.account-avatar {
  display: grid;
  width: 28px;
  height: 28px;
  place-items: center;
  border-radius: 50%;
  background: var(--wm-sage);
  color: var(--wm-pine);
  font-family: var(--wm-serif);
  font-size: 13px;
}

.account-avatar--clay {
  background: rgba(180, 95, 63, 0.13);
  color: var(--wm-clay);
}

.account-name {
  color: var(--wm-ink);
  font-size: 13px;
  font-weight: 600;
}

.account-agent {
  color: var(--wm-muted);
  font-family: var(--wm-mono);
  font-size: 10px;
  text-align: right;
}

.account-status {
  color: var(--wm-pine);
  font-size: 10px;
}

.account-status::before {
  display: inline-block;
  width: 5px;
  height: 5px;
  margin-right: 4px;
  border-radius: 50%;
  background: var(--wm-pine);
  vertical-align: 1px;
  content: '';
}

.message-types {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
  margin-top: 16px;
}

.message-types span {
  min-width: 52px;
  padding: 5px 9px;
  border: 1px solid var(--wm-line);
  color: var(--wm-muted);
  font-size: 10px;
  line-height: 1.2;
  text-align: center;
}

.card-note {
  margin: 18px 0 0;
  color: var(--wm-muted);
  font-size: 11px;
  line-height: 1.7;
}

@media (max-width: 900px) {
  .account-card {
    margin-left: 0;
    transform: none;
  }
}
</style>
