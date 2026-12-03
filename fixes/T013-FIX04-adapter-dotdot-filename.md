# T013-FIX04 — 修复：适配器误拒 `..foo` 文件名

- **TASK_ID:** P037-T013-FIX04
- **级别：** P2（审查 `reviews/T013_REVIEW.md` §4 P2-03）
- **BASE_COMMIT:** `1a5d3b889f56c02fc0979f5f6fbcede6a33bd8dc`（冻结候选；以总控派发时的实际 base 为准）
- **输入：** 本任务卡、`reviews/T013_REVIEW.md` §4 P2-03、
  `src/adapters/claude-code.ts` 与 `src/adapters/opencode-v2.ts` 的
  `toWorkspaceRelative`、`src/core/path-policy.ts`（对照：CLI 策略只拒 `..` 段）

## 缺陷

两适配器的 `toWorkspaceRelative` 用 `rel.startsWith("..")` 判断越界，把合法
文件名 `..foo`（及 `..foo/bar.ts`）误判为越界（返回 `null` → 工具调用被
`path-rejected` 拒收）。CLI 路径策略本身允许此类名（只拒 `..` 段）。

## 复现步骤（审查已实测，`npm run build` 后）

```js
import { toWorkspaceRelative } from "./dist/src/adapters/claude-code.js";
toWorkspaceRelative("/tmp/ws", "/tmp/ws/..foo");        // 实际：null（应为 "..foo"）
toWorkspaceRelative("/tmp/ws", "/tmp/ws/..foo/bar.ts"); // 实际：null（应为 "..foo/bar.ts"）
// opencode-v2.ts 的同名函数结果相同
```

## 改动范围

- 两适配器的 `toWorkspaceRelative`：把 `rel.startsWith("..")` 改为
  `rel === ".." || rel.startsWith("../")`（另须保留 `rel === ""` 与
  `isAbsolute(rel)` 的拒绝分支不变）。
- 测试：两适配器各补回归（`..foo`、`..foo/bar.ts` 通过；`../secret`、
  `a/../../secret` 仍拒）。
- **禁止修改：** 其余生产源码、计划/项目书、T001–T012 证据。

## 验收命令

```bash
npm run typecheck          # exit 0
npm test -- --run adapters # 全部通过，含新增回归
npm test                   # 全量通过（冻结时 339；以验收时实测为准）
```

## 完成定义

- 复现输入返回正确的 workspace-relative 路径；
- 真越界路径仍被拒（既有测试通过）；
- 交接含复测日志与新增测试编号。

## 失败回退

回退到 BASE_COMMIT。
