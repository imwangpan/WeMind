# @wemind/web

WeMind 本地 Web 管理界面（Vue 3 + Vite + TypeScript）。

## 定位

- 与 TUI 共用 `packages/ui-contract/openapi.yaml` 的类型和 daemon `/api/v1`。
- 只绑定本机回环地址；生产形态由 daemon 同源托管，不单独暴露端口。
- 当前是管理界面骨架：任务列表/详情、日志、脱敏配置、停止/重试。

## 开发

```bash
cd apps/web
npm install
# daemon 的端口和 token 从 <账号>/ui.json 读
WEMIND_UI_URL=http://127.0.0.1:4310 WEMIND_UI_TOKEN=<token> npm run dev
```

打开 `http://127.0.0.1:4311`。Vite 把 `/api` 代理到 `WEMIND_UI_URL`，并在开发时注入 Bearer token；浏览器不会直接看到 token。

```bash
npm run build      # vue-tsc --noEmit && vite build
npm run typecheck
```

## 后续

- 由 daemon 托管 `dist/`，同源注入 token/cookie（不再需要 Vite 代理）。
- 平台包 `@wemind/web` 与 `@wemind/cli` 同版本发布，按需安装到 `~/.wemind/web/<version>/`。
- 与 TUI 保持同一套 OpenAPI 契约；改接口先改 `packages/ui-contract/openapi.yaml`。
