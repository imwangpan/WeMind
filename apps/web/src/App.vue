<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import type { Config, Logs, Overview, Task, TaskDetail, TaskStatus } from "@wemind/ui-contract";
import { api, ApiError } from "./api";

type Tab = "tasks" | "logs" | "config";

const tab = ref<Tab>("tasks");
const overview = ref<Overview | null>(null);
const tasks = ref<Task[]>([]);
const detail = ref<TaskDetail | null>(null);
const logs = ref<Logs | null>(null);
const config = ref<Config | null>(null);
const selectedId = ref<number | null>(null);
const loading = ref(true);
const busy = ref(false);
const error = ref<string | null>(null);
const filter = ref<TaskStatus | "">("");
const errorsOnly = ref(false);

let timer: ReturnType<typeof setInterval> | undefined;

const visibleTasks = computed(() =>
  filter.value ? tasks.value.filter((task) => task.status === filter.value) : tasks.value,
);

const accountLabel = computed(() => {
  if (!overview.value) return "正在连接 daemon…";
  const { key, owner } = overview.value.account;
  return owner ? `${key} · ${owner}` : key;
});

function describeError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 401)
      return "没有拿到 UI token。请从账号目录的 ui.json 确认 token，或让 daemon 托管页面。";
    return `${err.code}：${err.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}

async function refresh(silent = false) {
  if (!silent) loading.value = true;
  try {
    const [nextOverview, nextTasks] = await Promise.all([
      api.overview(),
      api.tasks(filter.value || undefined),
    ]);
    overview.value = nextOverview;
    tasks.value = nextTasks;
    error.value = null;
    if (selectedId.value !== null) {
      detail.value = await api.task(selectedId.value);
    }
  } catch (err) {
    error.value = describeError(err);
  } finally {
    loading.value = false;
  }
}

async function openTask(task: Task) {
  selectedId.value = task.id;
  try {
    detail.value = await api.task(task.id);
  } catch (err) {
    error.value = describeError(err);
  }
}

async function refreshLogs() {
  try {
    logs.value = await api.logs(200, errorsOnly.value);
  } catch (err) {
    error.value = describeError(err);
  }
}

async function refreshConfig() {
  try {
    config.value = await api.config();
  } catch (err) {
    error.value = describeError(err);
  }
}

async function switchTab(next: Tab) {
  tab.value = next;
  if (next === "logs" && !logs.value) await refreshLogs();
  if (next === "config" && !config.value) await refreshConfig();
}

async function stopTask() {
  if (!detail.value) return;
  if (!window.confirm(`停止任务 #${detail.value.id}？`)) return;
  busy.value = true;
  try {
    await api.stop(detail.value.id);
    await refresh(true);
  } catch (err) {
    error.value = describeError(err);
  } finally {
    busy.value = false;
  }
}

async function retryTask() {
  if (!detail.value) return;
  if (!window.confirm(`重试任务 #${detail.value.id}？会重新投递“继续”。`)) return;
  busy.value = true;
  try {
    await api.retry(detail.value.id);
    await refresh(true);
  } catch (err) {
    error.value = describeError(err);
  } finally {
    busy.value = false;
  }
}

function formatTime(value: number | string | undefined): string {
  if (value === undefined) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${seconds % 60}s`;
}

onMounted(async () => {
  await refresh();
  timer = setInterval(() => void refresh(true), 2000);
});

onUnmounted(() => {
  if (timer) clearInterval(timer);
});
</script>

<template>
  <div class="shell">
    <aside class="sidebar">
      <div class="brand">WeMind</div>
      <div class="account">{{ accountLabel }}</div>
      <nav>
        <button :class="{ active: tab === 'tasks' }" @click="switchTab('tasks')">任务</button>
        <button :class="{ active: tab === 'logs' }" @click="switchTab('logs')">日志</button>
        <button :class="{ active: tab === 'config' }" @click="switchTab('config')">配置</button>
      </nav>
      <div class="meta" v-if="overview">
        <div>daemon #{{ overview.daemon.pid }}</div>
        <div>运行 {{ formatDuration(overview.daemon.uptimeMs) }}</div>
        <div>大脑 {{ overview.brain.agent ?? "未配置" }}</div>
      </div>
    </aside>

    <main class="main">
      <header class="topbar">
        <div>
          <h1>本地管理</h1>
          <p class="muted">只读 + 停止/重试；所有请求只在本机回环地址。</p>
        </div>
        <button class="secondary" :disabled="loading" @click="refresh()">刷新</button>
      </header>

      <p v-if="error" class="error">{{ error }}</p>
      <p v-if="loading" class="muted">加载中…</p>

      <template v-if="tab === 'tasks'">
        <section class="cards" v-if="overview">
          <div class="card"><span>全部</span><strong>{{ overview.tasks.total }}</strong></div>
          <div class="card"><span>运行中</span><strong>{{ overview.tasks.running }}</strong></div>
          <div class="card"><span>等你回复</span><strong>{{ overview.tasks.waiting }}</strong></div>
          <div class="card">
            <span>待继续</span><strong>{{ overview.tasks.interrupted }}</strong>
          </div>
        </section>

        <section class="toolbar">
          <select v-model="filter" @change="refresh()">
            <option value="">全部状态</option>
            <option value="pending">待开始</option>
            <option value="running">运行中</option>
            <option value="waiting">等你回复</option>
            <option value="interrupted">待继续</option>
          </select>
          <span class="muted">{{ visibleTasks.length }} 条</span>
        </section>

        <div class="split">
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>#</th>
                  <th>Agent</th>
                  <th>状态</th>
                  <th>轮次</th>
                  <th>摘要</th>
                  <th>开始</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="task in visibleTasks"
                  :key="task.id"
                  :class="{ selected: task.id === selectedId }"
                  @click="openTask(task)"
                >
                  <td>{{ task.id }}</td>
                  <td>{{ task.agent }}</td>
                  <td>
                    <span class="badge" :data-status="task.status">{{ task.statusLabel }}</span>
                  </td>
                  <td>{{ task.turns }}</td>
                  <td class="summary">{{ task.summary || "—" }}</td>
                  <td>{{ formatTime(task.startedAt) }}</td>
                </tr>
                <tr v-if="visibleTasks.length === 0">
                  <td colspan="6" class="empty">没有任务</td>
                </tr>
              </tbody>
            </table>
          </div>

          <aside class="detail" v-if="detail">
            <div class="detail-head">
              <h2>任务 #{{ detail.id }}</h2>
              <span class="badge" :data-status="detail.status">{{ detail.statusLabel }}</span>
            </div>
            <dl>
              <dt>账号</dt>
              <dd>{{ detail.key }}</dd>
              <dt>Agent</dt>
              <dd>{{ detail.agent }}</dd>
              <dt>轮次</dt>
              <dd>{{ detail.turns }}</dd>
              <dt>开始</dt>
              <dd>{{ formatTime(detail.startedAt) }}</dd>
              <dt>耗时</dt>
              <dd>{{ formatDuration(detail.durationMs) }}</dd>
              <dt>目录</dt>
              <dd>{{ detail.cwd ?? "—" }}</dd>
              <dt>来源</dt>
              <dd>{{ detail.origin ?? "—" }}</dd>
            </dl>
            <div class="actions">
              <button
                :disabled="busy || !['running', 'pending'].includes(detail.status)"
                @click="stopTask"
              >
                停止
              </button>
              <button :disabled="busy || detail.status !== 'interrupted'" @click="retryTask">
                重试
              </button>
            </div>
            <h3>最近输出</h3>
            <pre class="output">{{ detail.lastOutput || "暂无输出" }}</pre>
          </aside>
        </div>
      </template>

      <template v-if="tab === 'logs'">
        <section class="toolbar">
          <label
            ><input v-model="errorsOnly" type="checkbox" @change="refreshLogs" /> 只看错误</label
          >
          <button class="secondary" @click="refreshLogs">刷新日志</button>
          <span class="muted" v-if="logs"
            >{{ logs.path }} · {{ logs.shown.length }}/{{ logs.total }} 行</span
          >
        </section>
        <pre class="logs">{{ logs?.shown.join("\n") || "暂无日志" }}</pre>
      </template>

      <template v-if="tab === 'config'">
        <section class="config" v-if="config">
          <div><span>账号目录</span><code>{{ config.dataDir }}</code></div>
          <div><span>home 模式</span><code>{{ config.homeMode }}</code></div>
          <div>
            <span>大脑</span
            ><code
              >{{ config.brain.agent ?? "未配置" }} / {{ config.brain.model ?? "默认模型" }}</code
            >
          </div>
          <div><span>worker</span><code>{{ config.brain.workerAgent ?? "未配置" }}</code></div>
          <div><span>回复风格</span><code>{{ config.wechat.replyStyle ?? "默认" }}</code></div>
          <div><span>委派</span><code>{{ config.wechat.delegation }}</code></div>
          <div>
            <span>控制 MCP</span
            ><code>{{
              config.controlMcp.running ? `运行中 :${config.controlMcp.port}` : "未运行"
            }}</code>
          </div>
          <div><span>brain.json</span><code>{{ config.files.brain }}</code></div>
          <div><span>wechat-settings.json</span><code>{{ config.files.wechat }}</code></div>
          <div><span>runtime.json</span><code>{{ config.files.homeMode }}</code></div>
        </section>
      </template>
    </main>
  </div>
</template>
