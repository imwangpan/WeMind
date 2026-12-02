<script setup lang="ts">
import { Trans } from '@lingui/vue/macro'
</script>

<template>
  <div class="local-card">
    <div class="local-device">
      <div class="device-head">
        <span class="device-dot"></span>
        <span><Trans>你的电脑</Trans></span>
      </div>

      <div class="local-node"><Trans>微信消息</Trans></div>
      <div class="local-line" aria-hidden="true"></div>
      <div class="local-node local-node--main"><Trans>WeMind 数据目录</Trans></div>
      <div class="local-line" aria-hidden="true"></div>
      <div class="local-node"><Trans>你的 Agent</Trans></div>

      <div class="local-cloud">
        <span class="cloud-strike"><Trans>WeMind 云端</Trans></span>
        <span><Trans>没有</Trans></span>
      </div>
    </div>

    <ul class="local-chips">
      <li><Trans>本机运行</Trans></li>
      <li><Trans>只处理白名单</Trans></li>
      <li><Trans>敏感文件拦截</Trans></li>
      <li><Trans>附件有上限</Trans></li>
      <li><Trans>按账号隔离</Trans></li>
      <li><Trans>MIT 开源</Trans></li>
    </ul>

    <p class="card-note"><Trans>不注册云端账号，数据留在你自己的电脑上。</Trans></p>
  </div>
</template>

<style scoped>
.local-card {
  max-width: 480px;
  padding: 24px 26px 22px;
  border: 1px solid var(--wm-line);
  background:
    radial-gradient(circle at 88% 12%, rgba(79, 111, 82, 0.08), transparent 14rem),
    rgba(255, 253, 248, 0.74);
  box-shadow: 12px 18px 0 rgba(216, 205, 187, 0.22);
}

.local-device {
  padding: 16px 18px 18px;
  border: 1px solid var(--wm-line);
  background: rgba(246, 241, 231, 0.7);
}

.device-head {
  display: flex;
  align-items: center;
  gap: 7px;
  padding-bottom: 12px;
  border-bottom: 1px solid rgba(216, 205, 187, 0.7);
  color: var(--wm-muted);
  font-size: 10px;
  letter-spacing: 0.08em;
}

.device-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--wm-pine);
}

.local-node {
  padding: 8px 0;
  color: var(--wm-muted);
  font-size: 11px;
  text-align: center;
}

.local-node--main {
  color: var(--wm-pine);
  font-weight: 600;
}

.local-line {
  width: 1px;
  height: 10px;
  margin: 0 auto;
  background: var(--wm-line);
}

.local-cloud {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px dashed var(--wm-line);
  color: var(--wm-clay);
  font-size: 10px;
}

.cloud-strike {
  text-decoration: line-through;
  text-decoration-thickness: 1px;
  opacity: 0.65;
}

.local-chips {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 7px;
  margin: 16px 0 0;
  padding: 0;
  list-style: none;
}

.local-chips li {
  padding: 5px 9px;
  border: 1px solid var(--wm-line);
  color: var(--wm-muted);
  font-size: 10px;
  line-height: 1.2;
  text-align: center;
}

.card-note {
  margin: 16px 0 0;
  color: var(--wm-muted);
  font-size: 11px;
  line-height: 1.7;
}

@media (max-width: 900px) {
  .local-card {
    box-shadow: none;
  }
}
</style>
