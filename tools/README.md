# tools

开发期工具，**不进发布包、不进 `npm test`、不进 CI**。这里的东西随时可改，但改了要自己记得跑一遍 lint/format。

| 目录             | 做什么                                                                                                                                                                                                                                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ilink-sandbox/` | 「真机替身」演练台：本地假 iLink 服务端 + 故障注入，让真 daemon 走完整链路，不用真手机发消息。用法与剧本格式见 [`ilink-sandbox/README.md`](ilink-sandbox/README.md)，服务端行为以 [`docs/审查与质量记录/实测-iLink服务端行为-2026-12-05.md`](../docs/审查与质量记录/实测-iLink服务端行为-2026-12-05.md) 为准 |

```bash
node --import tsx tools/ilink-sandbox/src/index.ts                                  # 正常链路
node --import tsx tools/ilink-sandbox/src/index.ts --script tools/ilink-sandbox/scripts/faults.json
```

## 这里的代码会被什么检查

`npm run typecheck` 会查 `tools/tsconfig.json`（扫描式发现：`packages/*/tsconfig.json` 加上 `tools/`，见 `scripts/typecheck.mjs`）。
`oxlint` 与 `oxfmt` 覆盖全仓，所以 `tools/` 也在范围内。

不会自动发生的两件事：`vitest` 只收 `packages/**/*.test.ts` 与 `scripts/**/*.test.mjs`，这里的测试不会跑；`tsdown` 只打两个发布包，这里的代码不会进产物。
