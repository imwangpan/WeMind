# TUI 发版流程

> 最后核对：2026-12-04
>
> 本文是 TUI 平台包与 `@wemind/cli` beta/正式版的发版操作手册。npm 与 GitHub 上“谁点哪里、跑什么命令”都写在这里；代码发布仍以 [`如何发布新版本.md`](如何发布新版本.md) 为总纲。

## 1. 发布物与版本

一次 TUI 发版包含四类包：

| 包                              | 作用                                          | 版本来源                              |
| ------------------------------- | --------------------------------------------- | ------------------------------------- |
| `@wemind/tui`                   | 元包；只带平台包依赖，不提供命令              | `packages/tui/package.json`           |
| `@wemind/tui-<platform>-<arch>` | 某个平台的 TUI 二进制                         | 与 `@wemind/tui` 完全一致             |
| `@wemind/cli`                   | `wemind` 命令、daemon、UI API、TUI 安装器     | `packages/wechat-daemon/package.json` |
| `@wemind/wechat-mcp`            | MCP server；改了 `wechat-ilink-core` 时一起发 | `packages/wechat-mcp/package.json`    |

TUI 和 CLI **独立版本**。TUI 用 `wemind.minCliVersion` 声明最低 CLI 版本；CLI 不依赖 TUI。首个 beta 取值示例：TUI `0.1.0-beta.1`，`minCliVersion: "2.4.0-beta.1"`；CLI `2.4.0-beta.1`。正式版：TUI `0.1.0`，`minCliVersion: "2.4.0"`，CLI `2.4.0`。

平台包命名固定为：

- `@wemind/tui-win32-x64`
- `@wemind/tui-darwin-x64`
- `@wemind/tui-darwin-arm64`
- `@wemind/tui-linux-x64`
- `@wemind/tui-linux-arm64`

beta 版本示例：CLI `2.4.0-beta.1`、TUI `0.1.0-beta.1`。正式版示例：CLI `2.4.0`、TUI `0.1.0`。

**beta 绝不更新 `latest`**。beta 用 `beta` dist-tag；正式版才更新 `latest`。

## 2. 一次性准备

### 2.1 npm

1. 确认账号能发布 `@wemind` scope：
   ```bash
   npm login
   npm whoami
   npm access ls-packages @wemind
   ```
2. 首次发布平台包时，npm 上还不存在这些包，**Trusted Publishing 也还不能配置**。第一次必须本地发布：
   ```bash
   npm publish ./packages/tui-win32-x64 --tag beta --access public
   ```
   浏览器完成 OTP/2FA 确认。
3. 平台包首次发布后，到 npm 包设置里配置 Trusted Publisher：
   - Package settings → Trusted publishing
   - GitHub owner：`imwangpan`
   - Repository：`WeMind`
   - Workflow：`tui-publish.yml`
   - Environment：`npm-publish`（如果 workflow 使用 environment）
4. `@wemind/cli` 已有 Trusted Publishing，不需要再配；确认 workflow 仍是 `wemind-publish.yml`。
5. 建议给 npm 账号开启 2FA；CI 发布不要用长期 token，优先 OIDC。

### 2.2 GitHub

1. 仓库：`imwangpan/WeMind`。
2. 创建 environment `npm-publish`（Settings → Environments），可加 required reviewers；发布 job 使用它。
3. Actions 权限：
   - workflow 需要 `id-token: write`（npm provenance）
   - `contents: read`
   - 如果要创建 GitHub Release，另给 `contents: write`
4. 分支保护：`main` 只接受通过 CI 的合并；发布提交必须先在 `main` 上。
5. 可选 secrets（只在需要签名时）：
   - Windows：`WINDOWS_CERT_PFX_BASE64`、`WINDOWS_CERT_PASSWORD`
   - macOS：`APPLE_CERT_P12_BASE64`、`APPLE_CERT_PASSWORD`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID`
   - 或使用 Apple App Store Connect API Key：`APPLE_API_KEY_ID`、`APPLE_API_ISSUER_ID`、`APPLE_API_KEY_P8`
6. 创建 tag 前确认本地 remote：
   ```bash
   git remote -v
   ```

## 3. 发版前检查

### 3.1 GitHub 上

1. 分支合并到 `main`。TUI 功能分支是 `feat/tui`；合并前确认：
   - `npm run verify` 通过
   - `apps/tui` 的 `go test ./...`、`go vet ./...` 通过
   - `apps/web` 不进入本次发布（当前暂停）
2. 确认 `main` 上 CI（`.github/workflows/ci.yml`）全绿。
3. 确认没有把 `TASK_NOTES.md`、本地 `apps/web/node_modules`、`apps/tui/wemind-tui.exe` 提交进去。

### 3.2 本地

```bash
npm run verify
cd apps/tui && go test ./... && go vet ./... && cd ../..
```

### 3.3 升版本

beta：

```bash
npm version 2.4.0-beta.1 --workspace @wemind/cli --no-git-tag-version
npm version 0.1.0-beta.1 --workspace @wemind/tui --no-git-tag-version
npm install --package-lock-only --ignore-scripts
```

元包 `packages/tui/package.json` 的 `wemind.minCliVersion` 要和本次最低 CLI 对齐：beta 写 `2.4.0-beta.1`，正式版写 `2.4.0`。平台包版本由构建脚本从元包版本读取，不要手写多套。

如果本次改了 `packages/wechat-ilink-core/**`，同时升 MCP：

```bash
npm version 1.1.5-beta.1 --workspace @wemind/wechat-mcp --no-git-tag-version
```

### 3.4 CHANGELOG

在 `docs/发布与变更记录/CHANGELOG.md` 增加 beta 段，写清：

- TUI 新命令与平台支持；
- 已知限制（例如只支持 Windows x64、未签名）；
- 安装方式；
- 是否需要从旧的 `~/.wemind/tui` 缓存迁移到 npm 全局安装。

### 3.5 提交

```bash
git add packages/wechat-daemon/package.json packages/wechat-mcp/package.json \
  packages/tui/package.json packages/tui-*/package.json package-lock.json \
  apps/tui packages/wechat-daemon/src packages/wechat-ilink-core/src \
  docs
git commit -m "chore: release cli 2.4.0-beta.1 / tui 0.1.0-beta.1"
git push origin main
```

**版本号与源码必须在同一个 commit**，否则 CI 可能只看到版本号变化或只看到源码变化。

## 4. 构建平台包

### 4.1 目标矩阵

| 包                 | GOOS    | GOARCH | 产物             |
| ------------------ | ------- | ------ | ---------------- |
| `tui-win32-x64`    | windows | amd64  | `wemind-tui.exe` |
| `tui-darwin-x64`   | darwin  | amd64  | `wemind-tui`     |
| `tui-darwin-arm64` | darwin  | arm64  | `wemind-tui`     |
| `tui-linux-x64`    | linux   | amd64  | `wemind-tui`     |
| `tui-linux-arm64`  | linux   | arm64  | `wemind-tui`     |

TUI 是纯 Go、`CGO_ENABLED=0`，可以在一个 Linux runner 上全部交叉编译。

### 4.2 构建命令

```bash
cd apps/tui
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 \
  go build -trimpath -ldflags "-s -w -X main.version=0.1.0-beta.1" \
  -o ../../packages/tui-win32-x64/bin/wemind-tui.exe ./cmd/wemind-tui
```

其它平台只换 `GOOS/GOARCH` 和输出路径。

### 4.2.1 用 GitHub Actions 构建五平台

仓库已有 `.github/workflows/tui-build.yml`：推送 `tui-v*` tag 或手动触发后，矩阵会分别用 Windows、Ubuntu、macOS runner 构建 5 个平台，生成带可执行位的 `.tgz` 和裸二进制。

```bash
git tag -a tui-v0.1.0 -m "TUI 0.1.0"
git push origin tui-v0.1.0
```

构建完成后在 Actions → Build TUI platform packages → 对应 run 下载 artifacts。每个 artifact 里有：

- `wemind-tui-<tag>-0.1.0.tgz`
- `wemind-tui-<tag>`（Windows 为 `.exe`）

这一步只构建，不发布；确认包内容后再按第 5 节手动 `npm publish`，避免 CI 误发或 token 权限过大。

### 4.3 平台包结构

```text
packages/tui-win32-x64/
  package.json
  bin/wemind-tui.exe
```

`package.json`：

```json
{
  "name": "@wemind/tui-win32-x64",
  "version": "0.1.0-beta.1",
  "os": ["win32"],
  "cpu": ["x64"],
  "files": ["bin"],
  "license": "MIT",
  "repository": {
    "type": "git",
    "url": "https://github.com/imwangpan/WeMind.git"
  }
}
```

不要写 `bin` 字段：安装器按 `node_modules/@wemind/tui-.../bin/wemind-tui[.exe]` 直接找文件。`os`/`cpu` 由 npm 在安装时过滤。

### 4.4 可执行位

Linux/macOS 包在 `npm pack` 前必须：

```bash
chmod 755 packages/tui-linux-x64/bin/wemind-tui
chmod 755 packages/tui-darwin-x64/bin/wemind-tui
chmod 755 packages/tui-darwin-arm64/bin/wemind-tui
```

原因和兜底见第 8 节。

## 5. 发布平台包

### 5.1 首次发布

平台包第一次发布必须本地执行（npm 上还不存在，无法配置 Trusted Publisher）：

```bash
npm publish ./packages/tui-win32-x64 --tag beta --access public
```

按需重复其它平台。发布后立刻检查：

```bash
npm view @wemind/tui-win32-x64@0.1.0-beta.1 version
npm view @wemind/tui-win32-x64 dist-tags
```

### 5.2 后续发布

由 TUI 发布 workflow（计划名 `tui-publish.yml`）的 matrix 构建并发布。顺序必须是：

1. 所有平台包；
2. `@wemind/tui` 元包；
3. `@wemind/cli`；
4. 如果本次改了 core，`@wemind/wechat-mcp`。

平台包没发时元包安装会缺平台；元包没发时 `wemind tui install` 会 404；CLI 先发则用户可能拿到一个装不了 TUI 的 CLI。

### 5.3 发布 CLI

beta：

```bash
npm publish --workspace @wemind/cli --tag beta --provenance
```

正式版才用：

```bash
npm publish --workspace @wemind/cli --tag latest --provenance
```

如果 workflow 自动发布，确认版本含 `-` 时传 `--tag beta`；不要依赖 npm 默认的 `latest`。

### 5.4 发布 MCP（仅 core 改动时）

```bash
npm publish --workspace @wemind/wechat-mcp --tag beta --provenance
```

## 6. GitHub Release 与 tag

npm 发布成功后，用 CLI 的版本打这个发布批次的 tag（TUI 独立版本写在说明里）：

```bash
git tag -a v2.4.0-beta.1 -m "CLI 2.4.0-beta.1 / TUI 0.1.0-beta.1"
git push origin v2.4.0-beta.1
```

GitHub 网页操作：

1. Releases → Draft a new release
2. Tag：`v2.4.0-beta.1`
3. 勾选 **This is a pre-release**
4. 标题：`CLI 2.4.0-beta.1 / TUI 0.1.0-beta.1`
5. 说明：从 CHANGELOG 复制；写清安装命令、平台范围、已知限制
6. 附件：可选上传各平台 `wemind-tui` 二进制和 `SHA256SUMS`
7. 不要勾选 `Set as the latest release`

命令行等价：

```bash
gh release create v2.4.0-beta.1 \
  --prerelease \
  --title "CLI 2.4.0-beta.1 / TUI 0.1.0-beta.1" \
  --notes-file /tmp/release-notes.md
```

## 7. 发布后验收

在干净的测试机或临时目录：

```bash
npm i -g @wemind/cli@beta
npm i -g @wemind/tui@beta
wemind version
wemind tui
```

检查：

- `wemind version` 是 `2.4.0-beta.1`；
- `wemind tui status` 显示 TUI `0.1.0-beta.1`、`minCliVersion` 与当前 CLI 兼容；
- TUI 能启动、能连 daemon、能读任务/日志/配置；
- `wemind upgrade --tag beta --dry-run` 能识别已安装的 CLI/TUI；
- `npm view @wemind/cli dist-tags` 中 `latest` 仍是上一个正式版；
- `npm view @wemind/tui dist-tags` 中 `beta` 指向新版本；
- 卸载/回滚：
  ```bash
  npm i -g @wemind/cli@latest
  wemind tui uninstall
  ```

## 8. Linux/macOS 可执行位为什么麻烦

### 8.1 原因

Git 只记录一个 `100644`/`100755` 模式；Windows NTFS 没有 POSIX 可执行位。于是：

1. 在 Windows 上 `go build` 出的文件没有 `+x`；
2. `git add` 会记成 `100644`；
3. `npm pack` 在 Windows 上打 tar，文件模式可能变成 `0644`；
4. 用户 `npm install` 解包后得到 `0644`，执行 `./wemind-tui` 报 `Permission denied`。

即使构建在 Linux 上，经过 zip、`upload-artifact`/`download-artifact` 也可能丢模式，所以“构建时 chmod”还不够，打包/安装链路也要保证。

### 8.2 推荐解法

**CI 构建/打包在 Linux/macOS 上做**：build 后、`npm pack` 前 `chmod 755`；不要用 Windows runner 打 Unix 包。`wemind tui install` 必须和手工 `npm install -g` 完全等价，不能偷偷补 `chmod` 制造第二条安装路径。

**发布前检查 tarball 模式**：`npm pack` 后 `tar -tvf *.tgz` 必须是 `-rwxr-xr-x`；不对就重打，不要靠用户手动 chmod。

**用 tar 传产物**：CI artifact 用 `.tar.gz` 而不是裸文件/zip，tar 会保留模式。

**不要提交二进制**：`apps/tui/wemind-tui` 在 `.gitignore` 里；每次 CI 重新构建，避免 Git 模式问题。

可选：给平台包加 `bin` 字段，让 npm 安装时自动创建可执行 shim；但这会额外暴露一个全局 `wemind-tui` 命令，和 `wemind tui` 的入口重复，不推荐作为主方案。

## 9. 签名需要准备什么

### 9.1 Windows

需要：

- 代码签名证书（Authenticode）：
  - OV/EV 证书，或
  - Azure Trusted Signing / 云签名服务；
- 私钥访问方式（PFX + 密码、硬件 token、HSM 或云签名）；
- 时间戳服务（如 DigiCert timestamp）；
- CI 里的签名步骤（`signtool`）。

本地/CI 签名命令示例：

```powershell
signtool sign /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 `
  /f cert.pfx /p $env:CERT_PASSWORD `
  packages/tui-win32-x64/bin/wemind-tui.exe
signtool verify /pa packages/tui-win32-x64/bin/wemind-tui.exe
```

准备清单：

- 证书是否支持代码签名（不是普通 TLS 证书）；
- 私钥能否导出/是否在 HSM；
- 证书有效期与续期；
- CI secret 只放 base64 PFX 和密码，权限最小化；
- 签名后再打包，不要签完又改二进制。

beta 可以先不签，但 Windows SmartScreen 可能提示“未知发布者”。

### 9.2 macOS

需要：

- Apple Developer Program 账号（付费）；
- `Developer ID Application` 证书及私钥；
- 公证凭据：
  - Apple ID + app-specific password + Team ID，或
  - App Store Connect API Key（`.p8`、Key ID、Issuer ID）；
- 一台 macOS runner（签名/公证不能只在 Linux 上完成）。

流程：

```bash
codesign --force --options runtime --timestamp \
  --sign "Developer ID Application: <Name> (<TEAMID>)" \
  packages/tui-darwin-arm64/bin/wemind-tui

ditto -c -k --keepParent packages/tui-darwin-arm64/bin/wemind-tui \
  /tmp/wemind-tui.zip

xcrun notarytool submit /tmp/wemind-tui.zip \
  --apple-id "$APPLE_ID" \
  --team-id "$APPLE_TEAM_ID" \
  --password "$APPLE_APP_SPECIFIC_PASSWORD" \
  --wait
```

注意：

- 裸二进制不能像 `.app` 一样 `stapler staple`；公证票据通常在线校验，离线环境可能仍提示未验证；
- 签名后不能再 `strip`/改文件；
- beta 可以先不签，但 macOS 可能提示“无法验证开发者”，需要用户手动放行；
- 正式版建议签名 + 公证。

### 9.3 Linux

Linux 没有统一的系统级代码签名。建议：

- 发布 `SHA256SUMS`；
- 使用 npm provenance；
- 可选 Sigstore/cosign 签名；
- 不把“未签名”当成安全承诺。

## 10. 回滚

- beta 有问题：`npm deprecate @wemind/cli@2.4.0-beta.1 "原因"`，然后发 `2.4.0-beta.2`；不要移动 `latest`。
- 正式版有问题：`npm deprecate` + 发补丁；24 小时内且完全不可用才考虑 `npm unpublish`。
- 用户回滚：`npm i -g @wemind/cli@latest`；TUI 单独回滚用 `wemind tui uninstall` 后再装目标版本。
- GitHub Release 标记 pre-release 不要改成 latest。

## 11. 检查清单

发版前：

- [ ] `main` CI 绿
- [ ] `npm run verify` 通过
- [ ] `go test ./...` / `go vet ./...` 通过
- [ ] 版本号 TUI 元包/平台包一致，且 `minCliVersion` 与目标 CLI 兼容
- [ ] CHANGELOG 有 beta 段
- [ ] 平台包已构建并检查 `file`/大小
- [ ] Linux/macOS 二进制已 `chmod 755`
- [ ] 签名（如启用）已验证
- [ ] 先发平台包，再发 `@wemind/tui` 元包，最后发 CLI

发版后：

- [ ] `npm view` 版本与 dist-tag 正确
- [ ] `latest` 未被 beta 覆盖
- [ ] 干净机器安装/启动/卸载通过
- [ ] GitHub pre-release 已创建
- [ ] 文档与 CHANGELOG 已同步
