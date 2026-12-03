# SPEC_AMENDMENT_A — OpenCode `patch` / `apply_patch` 直接写入改为拒绝 (FIX-R1)

- **Amendment ID:** SPEC_AMENDMENT_A
- **Date:** 2026-12-03
- **Raised by:** 最终终审 R1 (FINAL_VERDICT: FAIL, P0-01) — 见 `~/workspace/P037_FINAL_REVIEW_R1_VERDICT.md` §2
- **Implemented by:** FIX-R1-01 (`fixes/FIX-R1-01-opencode-patch-refusal.md`) + FIX-R1-02 (`fixes/FIX-R1-02-adapter-race-regression.md`)
- **Status:** 已实施（分支 `fix-r1`）；待 R2 复审确认后随新发布包重新冻结
- **Frozen files NOT modified:** `01_spec/PROJECT_BOOK.md` 与 `01_spec/IMPLEMENTATION_PLAN.md` 一律未改；本文件是新增的修正记录（按 P035 的 SPEC_AMENDMENT 先例）

## 1. 偏离的冻结条款

`01_spec/IMPLEMENTATION_PLAN.md` §5 T009（OpenCode V2 适配器）：

- **目标：**“使用 OpenCode V2 `execute.before` / `execute.after` 工具 hook 接入显式 write/edit/apply_patch。”
- **完成定义：**“单文件显式写入被保护；多文件 patch 和 shell 写入明确拒绝/标记不支持。”

T009 原文把 `apply_patch` 列在“显式写入”之中，且未要求 patch 必须重定向——v1.0.0 的实现据此允许单文件 `patch` / `apply_patch` 直接写目标文件，after 钩子在目标 == 拟议哈希时发 `TOOL_APPLIED_VERIFIED` 收据，只在文档里注明残留窗口（原 `KNOWN_LIMITATIONS.md` §2 的 P2-10）。

## 2. 偏离原因（R1 P0-01）

终审 R1 认定该实现违反冻结项目书的两条 P0 门槛，因而是真产品缺陷，不是已知限制：

- `PROJECT_BOOK.md` §9.2：不可恢复人工内容丢失 **0 次 / 100 组**，“任意一次即 P0，禁止发布”。
- `PROJECT_BOOK.md` §13.2：风险“哈希检查与提交之间仍有竞态”级别 P0，缓解要求“原子交换/替换、被置换版本核验、回滚与备份”。

复现序列（裁决 §2.2）：T0 代理读基线 B；T1 before-hook 检查通过、返回 READY；T2 人工在编辑器写 H；T3 OpenCode patch 工具直接写 A 覆盖 H；T4 after-hook 见目标 == A 即发收据。H 静默丢失，且收据的 `recoverableVersions` 只含 B 与 A——H 从未被保存，无从恢复。T013 把它接受为 P2-10 已知限制，不能改变严重程度：公开记录一个危险窗口，不等于消除了这个窗口。原 P2-10 已被 R1 升级为 P0-01。

## 3. 新行为（取代 T009 对 patch 的原意）

1. **`execute.before` 一律拒绝 `patch` / `apply_patch`。**分派进 patch 分支后、做任何解析/暂存/检查之前即抛 `OpenCodeHookRefusal`（coverage `patch-direct-refused`）。目标零触碰，不读快照、不暂存、不记录 pending。拒绝理由明说：patch 无法重定向到 PatchRace 暂存文件、故不受保护，改用 `write` / `edit`（它们走 staging redirect + T006 原子提交提供器）。
2. **`execute.after` 永不为直接 patch 写发收据、永不报 `protected: true`。**目标 == 拟议哈希时报 `patch-direct-unprotected`（`protected: false`，`receipt` 为空），理由明说直接 patch 写不受保护、若有外部写入已无法区分、请重读后用 `write` / `edit`。目标仍 == base（什么都没写）时 `no-write-observed` 保留 `protected: true`；mismatch（`patch-result-mismatch`）、hook-error、cannot-verify 保持原样。after-hook 里 patch 分支的拟议哈希一律从事件 patchText + 基线重推导（FIX-R1-P2，P2-R1-06：原 pending 记录读取已删——patch 的 before 永不写 pending，该读取不可达）；重推导后统一进同一组收据分支。
3. **死代码清理。**coverage `applied-verified` 与 `patch-staged` 从 `OpenCodeCoverage` 联合类型删除；`OpenCodePatchRaceInfo.residualWindow` 字段删除；pending 记录的 `redirectKind` 只剩 `"staging-path"`（patch 的 pending 记录永不再产生）。grep 确认无残留引用，typecheck 0 错误。
4. **`patch` / `apply_patch` 仍保留在 `SUPPORTED_OPENCODE_TOOLS` 列表里。**原因：它们必须走到拒绝分支，而不是落入 unknown-tool 的放行 passthrough——移出列表会变成放行，正是 R1 P0-01 的漏洞本身。注释里已写明此原因。
5. **残留窗口已关闭。**窗口不是被“写得更醒目”，而是随拒绝而不存在：合规的工具不可能再执行直接 patch 写。诚实保留的局限（见 `KNOWN_LIMITATIONS.md` §2 与 FIX-R1-02 回归测试注释）：无视 before-hook 拒绝、强行直接写目标的流氓工具，hook 无法强制阻止；after-hook 会如实报未保护、无收据，但被覆盖的人工版 H 无法恢复——store 里只有基线 B，从无 H。

## 4. 影响范围

- **改动：**`src/adapters/opencode-v2.ts`（拒绝 + 不发收据 + 死代码清理 + 模块头文档）；`tests/unit/adapters/opencode.test.ts`（patch 测试重写 + 新增 T0–T4 确定性回归 2 个）；`README.md`、`SECURITY.md`、`KNOWN_LIMITATIONS.md`、`scripts/verify-docs.mjs`（门禁断言同步改成拒绝口径）、`.opencode/plugins/patchrace/README.md` 与 `index.ts`（插件文档同步）。
- **不动：**`01_spec/PROJECT_BOOK.md`、`01_spec/IMPLEMENTATION_PLAN.md`（冻结文件）；`07_release/` v1.0.0 冻结包（ZIP、manifest、SHA256SUMS——重新冻结是总控的后续步骤，不在本修复分支内做）；T001–T012 证据目录；CLI、T006 提交提供器、Claude Code 适配器、`write` / `edit` 全流程（测试不得退化）。
- **不适用条款：**T009 完成定义中的“单文件显式写入被保护”，自本修正起仅适用于 `write` / `edit`；`patch` / `apply_patch` 的受保护路径不存在，未来若要支持，必须实现补丁写入重定向、使其同样经过原子提交提供器（裁决 §2.6 第 4 项），并另立修正案。
- **门禁：**typecheck 0；全量测试（冻结时 376/376，新增 2 个回归后以实测为准）；repro:100 100/100、LOST 0；test:race 2/2；verify:docs PASS；build 0；verify:release PASS。`verify:handoff` 锚定旧冻结 manifest（freeze 7faeb28、376/376），在重冻前必然失败——属预期，非产品问题，见 FIX-R1-01 任务卡。

## 5. 引用

- R1 裁决全文：`~/workspace/P037_FINAL_REVIEW_R1_VERDICT.md` §2（P0-01）、§6（返工任务 FIX-R1-01/02/03）
- 任务卡：`fixes/FIX-R1-01-opencode-patch-refusal.md`、`fixes/FIX-R1-02-adapter-race-regression.md`
- 引用本修正案的文件：`src/adapters/opencode-v2.ts`（模块头）、`KNOWN_LIMITATIONS.md` §2、`README.md`、`SECURITY.md`、`.opencode/plugins/patchrace/README.md`
