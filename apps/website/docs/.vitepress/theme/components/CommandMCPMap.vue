<script setup lang="ts">
import { Trans } from '@lingui/vue/macro'
</script>

<template>
  <div class="command-card">
    <div class="command-head">
      <span class="command-label"><Trans>微信里直接发</Trans></span>
      <span class="command-count"><Trans>20+ 条指令</Trans></span>
    </div>

    <div class="command-list">
      <code>任务：整理这份文档</code>
      <code>任务列表</code>
      <code>会话列表</code>
      <code>继续</code>
    </div>

    <div class="command-flow">
      <span class="flow-node">WeMind</span>
      <span class="flow-arrow" aria-hidden="true">↔</span>
      <span class="flow-node flow-node--mcp"><Trans>本机 control MCP</Trans></span>
    </div>

    <p class="card-note">
      <Trans>外部 Agent 也能查任务、派活、回复、结束；默认只在本机开放。</Trans>
    </p>
  </div>
</template>

<style scoped>
.command-card {
  max-width: 480px;
  margin-left: auto;
  padding: 24px 26px 22px;
  border: 1px solid var(--wm-line);
  background: rgba(255, 253, 248, 0.74);
  box-shadow: 12px 18px 0 rgba(216, 205, 187, 0.22);
  transform: rotate(0.5deg);
}

.command-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 16px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--wm-line);
}

.command-label {
  color: var(--wm-ink);
  font-family: var(--wm-serif);
  font-size: 20px;
}

.command-count {
  color: var(--wm-clay);
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.1em;
}

.command-list {
  display: grid;
  gap: 7px;
  margin-top: 16px;
}

.command-list code {
  padding: 7px 10px;
  border-left: 2px solid var(--wm-sage);
  background: rgba(231, 237, 223, 0.54);
  color: var(--wm-ink);
  font-family: var(--wm-mono);
  font-size: 10px;
  line-height: 1.5;
}

.command-flow {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 20px;
  padding-top: 16px;
  border-top: 1px solid var(--wm-line);
}

.flow-node {
  padding: 6px 9px;
  border: 1px solid var(--wm-line);
  color: var(--wm-ink);
  font-family: var(--wm-mono);
  font-size: 9px;
  line-height: 1.2;
}

.flow-node--mcp {
  border-color: rgba(79, 111, 82, 0.35);
  background: var(--wm-sage);
}

.flow-arrow {
  color: var(--wm-clay);
  font-size: 13px;
}

.card-note {
  margin: 16px 0 0;
  color: var(--wm-muted);
  font-size: 11px;
  line-height: 1.7;
}

@media (max-width: 900px) {
  .command-card {
    margin-left: 0;
    box-shadow: none;
    transform: none;
  }
}
</style>
