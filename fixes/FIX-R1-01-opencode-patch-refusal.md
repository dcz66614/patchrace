# FIX-R1-01 — 修复 R1 P0-01：OpenCode `patch` / `apply_patch` 直接写入改为拒绝

- **TASK_ID:** P037-FIX-R1-01
- **级别：** P0（终审 R1 `~/workspace/P037_FINAL_REVIEW_R1_VERDICT.md` §2 P0-01；原 P2-10 已知限制升级为 P0）
- **BASE_COMMIT:** `34fadf9`（冻结候选 7faeb28 之后的 T014-FIX02 verified 提交；以总控派发时的实际 base 为准）
- **输入：** 本任务卡、R1 裁决 §2、§6（返工任务 P037-FIX-R1-01/03）、`src/adapters/opencode-v2.ts`（`handleExecuteBefore` / `handleExecuteAfter` 的 patch 分支）

## 缺陷

v1.0.0 的 OpenCode V2 适配器对单文件 `patch` / `apply_patch` 是“检查通过即放行直接写”：

- `handleExecuteBefore` 在 staging + check READY 后允许调用不重定向地执行（`redirectKind: "patch-direct"`，`protected: true`，coverage `patch-staged`）；
- `handleExecuteAfter` 在目标 == 拟议哈希时发 `TOOL_APPLIED_VERIFIED` 收据（`recoverableVersions` 只含 base 与 proposed），并报 `protected: true`、`residualWindow: true`。

复现序列（裁决 §2.2）：T0 代理读基线 B；T1 before-hook 检查通过返回 READY；T2 人工在编辑器写 H；T3 OpenCode patch 工具直接写 A 覆盖 H；T4 after-hook 见目标 == A 即发收据。H 静默丢失，且无从恢复。违反冻结项目书 §9.2（不可恢复人工内容丢失 0 次，任意一次即 P0）与 §13.2（哈希检查与提交之间的竞态属 P0）。仅改 README、把残留窗口写得更醒目，不接受为修复。

## 复现步骤（修复前，`npm run build` 后，用测试夹具复现）

```js
// tests/unit/adapters/opencode.test.ts 旧测试（修复前通过，修复后已改写）：
// 1. read 抓基线 B（before-read 夹具）；
// 2. before(patch A) 返回 patch-staged、protected: true；
// 3. 直接写目标为 A（模拟工具执行 patch）；
// 4. after 返回 applied-verified、receipt decision TOOL_APPLIED_VERIFIED、
//    protected: true、residualWindow: true。
// 若在步骤 2 与 3 之间人工写 H，H 会被步骤 3 覆盖，步骤 4 仍发收据——
// H 丢失且无收据外任何记录。
```

## 改动范围

- **仅 `src/adapters/opencode-v2.ts` 的 patch 路径（产品代码）：**
  - `handleExecuteBefore`：分派进 patch 分支后、做任何解析/暂存/检查之前即抛 `OpenCodeHookRefusal`（新 coverage `patch-direct-refused`），目标零触碰；拒绝理由明说 patch 无法重定向到暂存文件、故不受保护，改用 `write` / `edit`。
  - `handleExecuteAfter` 的 patch 分支：目标 == 拟议哈希时不再发收据，改报新 coverage `patch-direct-unprotected`（`protected: false`，`receipt` 为空），理由明说直接 patch 写不受保护、外部写入已无法区分、请重读后用 `write` / `edit`。拟议哈希一律从事件 patchText + 基线重推导（FIX-R1-P2，P2-R1-06：原 pending 记录读取已删——patch 的 before 永不写 pending，该读取不可达）。`no-write-observed`（目标仍 == base）保留 `protected: true`；mismatch / hook-error / cannot-verify 保持原样。
  - 死代码清理：coverage `applied-verified` 与 `patch-staged` 从 `OpenCodeCoverage` 删除；`OpenCodePatchRaceInfo.residualWindow` 字段删除；pending 记录 `redirectKind` 只剩 `"staging-path"`；`buildReceipt` 导入删除（本文件内仅 patch 收据用它）。grep 确认无残留引用，typecheck 0 错误。
  - 模块头文档重写：patch 小节改为“拒绝直接写入”，residual window 小节改为“该窗口已随拒绝而关闭（本路径不存在）”，`write` / `edit` 仍为受保护路径；`SUPPORTED_OPENCODE_TOOLS` 注释与 `classifyTool` 文档同步——`patch` / `apply_patch` 仍在受支持列表里，因为它们必须走到拒绝分支而不是 unknown-tool 的放行 passthrough（注释里写明原因；绝不能把 patch 移出支持列表）。
- **文档同步：**`KNOWN_LIMITATIONS.md` §1/§2/§10、`README.md`（表格 + 拒绝说明 + 第 209 行附近的 patch 条目）、`SECURITY.md`（第 47 行与第 134 行附近）、`.opencode/plugins/patchrace/README.md` 与 `index.ts` 全部改成拒绝口径；`scripts/verify-docs.mjs` 的 README 锚点由 `residual window` 改为 `patch direct writes are refused`（KNOWN_LIMITATIONS 的 `TOOL_APPLIED_VERIFIED` 锚点保留——§2 以历史记录形式仍记载该收据 wording）。
- **冻结规格不动：**`01_spec/PROJECT_BOOK.md` 与 `01_spec/IMPLEMENTATION_PLAN.md` 一律未改；T009 原文允许 patch 不重定向，本次行为与之偏离——新增 `01_spec/SPEC_AMENDMENT_A_OPENCODE_PATCH_REFUSAL.md`（偏离条款、原因、新行为、影响范围），KNOWN_LIMITATIONS §2 与 R2 草稿材料引用它。
- **禁止修改：**`07_release/` v1.0.0 冻结包（ZIP、manifest、SHA256SUMS 一律不动）；T001–T012 证据目录；CLI、T006 提交提供器、Claude Code 适配器。

## 验收命令（本分支实测，2026-12-03）

```bash
npm run typecheck          # exit 0
npm test                   # 378/378（16 文件；冻结时 376/376，+2 为 FIX-R1-02 的新回归）
npm run repro:100          # 100/100，LOST 0（证据 run-2026-12-03T01-45-12-710Z）
npm run test:race          # 2/2
npm run verify:docs        # PASS（4 文档 + LICENSE，54 包，T010 100/100 LOST 0，T001 8/8）
npm run build              # exit 0
npm run verify:release     # PASS（typecheck + 全量 + repro:100 + test:race + verify:docs + build）
npm run verify:handoff     # FAILED（19 项，exit 1）——预期，见“未解决的缺口”
```

`verify:handoff` 的 19 项失败全是冻结锚点不匹配（检查 3/4）：本分支改的 8 个文件与旧冻结 manifest（freeze 7faeb28）的哈希/大小不符；另有 3 项失败在修复前就已存在——验证提交 `34fadf9` 本身在冻结后改了 `03_tasks/TASK_INDEX.md` 一行（16316 → 16534 B），另两份文件（`07_release/REVIEW_INDEX.md`、`07_release/REVIEW_PACK_01.md`）为重冻打包时再生；经干净 `34fadf9` 工作树复现核实（补齐冻结 ZIP 原物 621,979 B 与缺失的证据文件后复跑），`verify:handoff` 在修复前已失败（3 项，exit 1）：TASK_INDEX 的 size、TASK_INDEX 的 SHA-256、`files modified vs freeze commit` 一项（列出 TASK_INDEX + REVIEW_INDEX + REVIEW_PACK_01）。裸 worktree（不补 ZIP 与证据）会跑出 7 项，其中 4 项是缺文件 artifact，不得计入。（FIX-R1-P2，P2-R1-01：原卡称“修复前已失败（4 项）”，与独立审查的干净 worktree 复现（3 项）不符，已按复现条件更正。）冻结的 ZIP 本身完好（检查 5/6/7 全过，本分支未碰 `07_release/` 与 ZIP）。重冻是总控的后续步骤，不在本分支做。

## 完成定义

- `before(patch)` / `before(apply_patch)` 一律抛 `OpenCodeHookRefusal`（`patch-direct-refused`），目标字节不变、无 pending 记录；
- `after` 对目标 == 拟议的直接 patch 写报 `patch-direct-unprotected`、`protected: false`、无收据；`grep` 全仓无 `applied-verified` / `residualWindow` / `TOOL_APPLIED_VERIFIED` 的现行语义残留（仅历史记录句）；
- `write` / `edit` 全流程测试无退化；插件 wiring 测试通过；
- 上述门禁除 `verify:handoff`（待重冻）外全部 exit 0。

## 失败回退

回退到 BASE_COMMIT `34fadf9`；不放宽任何拒绝语义，不恢复 `TOOL_APPLIED_VERIFIED` 收据。
