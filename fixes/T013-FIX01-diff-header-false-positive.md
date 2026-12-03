# T013-FIX01 — 修复：diff 头计数把 hunk 体内的 `--- `/`+++ ` 行误算为文件头

- **TASK_ID:** P037-T013-FIX01
- **级别：** P1（审查 `reviews/T013_REVIEW.md` §4 P1-01）
- **BASE_COMMIT:** `1a5d3b889f56c02fc0979f5f6fbcede6a33bd8dc`（冻结候选；以总控派发时的实际 base 为准）
- **输入：** 本任务卡、`reviews/T013_REVIEW.md` §4 P1-01、`src/core/path-policy.ts`（`validateDiffTargets`）、`src/core/patch.ts`（`parseUnifiedDiff` 调用点）

## 缺陷

`validateDiffTargets` 用 `lines.filter(l => l.startsWith("--- "))` /
`lines.filter(l => l.startsWith("+++ "))` 对**全行**计数。hunk 体内删除行 `-` +
内容 `-- ...` 恰好拼出 `--- ` 前缀（新增行 `+` + `++ ...` 拼出 `+++ ` 前缀），
导致合法单文件 diff 被判 `MULTI_FILE_DIFF`。

## 复现步骤（审查已实测，`npm run build` 后）

```js
// node /tmp/t013-probes.mjs（审查探针；或直接调 dist）
import { parseUnifiedDiff } from "./dist/src/core/patch.js";
const patch = [
  "--- a/src/x.ts", "+++ b/src/x.ts", "@@ -1,3 +1,2 @@",
  " line1", "--- comment line", " line3", "",
].join("\n");
parseUnifiedDiff("/tmp/ws", patch);
// 实际：抛 MULTI_FILE_DIFF "patch declares 2 source and 1 target files"
// 对照：同一补丁 git apply --check exit 0
```

同理，新增 `++ ...` 行 → `1 source and 2 target files`。影响 CLI `prepare` 与两
适配器（`buildFullFileDiff` 全文件 diff 同样会产生此类行）。

## 改动范围

- 仅 `src/core/path-policy.ts` 的 `validateDiffTargets`：只在首个 `@@` 之前
  统计 `--- `/`+++ `（或只取首次出现的 `--- `/`+++ ` 对），hunk 体行不再参与
  计数。`diff --git` 计数、`rename/delete/mode-change` 禁令检查保持原样
  （体行首字符恒为 ` `/`-`/`+`，拼不出那些行首，故不受影响——改动时须保持
  这一性质并写测试锁定）。
- 测试：`tests/unit/path-policy.test.ts` 和/或 `tests/unit/patch.test.ts`
  新增回归：删 `-- ...` 行、增 `++ ...` 行均通过；真多文件 diff 仍拒
  （`MULTI_FILE_DIFF`）；`--- `/`+++ ` 头缺失/不匹配仍拒。
- **禁止修改：** 其余生产源码、计划/项目书、T001–T012 证据。

## 验收命令

```bash
npm run typecheck          # exit 0
npm test -- --run patch path-policy   # 全部通过，含新增回归
npm test                   # 全量通过（冻结时 339；以验收时实测为准）
npm run repro:100          # 100/100，LOST 0
```

## 完成定义

- 上述复现输入可正常 prepare（git 接受的单文件 diff 不再被误判）；
- 真多文件 / binary / rename / delete 等拒绝语义全部保留（既有测试通过）；
- 交接含复测日志与新增测试编号。

## 失败回退

回退到 BASE_COMMIT；不放宽任何拒绝语义。
