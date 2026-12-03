# FIX-R1-02 — 适配器竞态回归：T0–T4 确定性测试（R1 P0-01）

- **TASK_ID:** P037-FIX-R1-02
- **级别：** P0（终审 R1 `~/workspace/P037_FINAL_REVIEW_R1_VERDICT.md` §2.4、§6 返工任务 P037-FIX-R1-02；R1 指出原回归缺少 before READY → 人工修改 H → patch 写入 A → after 的关键测试）
- **BASE_COMMIT:** `34fadf9`（与 FIX-R1-01 同 base）
- **输入：** 本任务卡、R1 裁决 §2.2（T0–T4 复现序列）、`tests/unit/adapters/opencode.test.ts`、`fixtures/hooks/opencode/`（before-patch / before-patch-v1 / after-patch）

## 缺陷（测试缺口）

原 `tests/unit/adapters/opencode.test.ts` 第 766–783 行断言“patch 目标 == 拟议即 verified 发收据”（`applied-verified` + `TOOL_APPLIED_VERIFIED`），第 804–815 行（重推导）同理；另有 before-patch 一组断言 `patch-staged` 成功。没有任何一个测试覆盖 R1 的关键序列：before READY → 人工修改 H → patch 工具写 A → after。100 组竞态实验只验证 T006 原子提交提供器，不能替代对 OpenCode 直接写入路径的验证。

## 改动范围

- **仅 `tests/unit/adapters/opencode.test.ts`：**
  - 重写 before-patch 一组（7 个测试）：单文件 patch、apply_patch（V1 名）、多文件、Add/ malformed / bad-context、无基线 + stale 基线、越界目标——全部改为断言 `patch-direct-refused`（拒绝先于解析/基线/检查，故旧的 `unsupported-patch` / `parse-refused` / `prepare-refused` / `no-baseline` / `check-refused` / `path-rejected` 区分已不存在，测试注释写明原因）；目标 untouched；无 pending 记录。无尾换行那个测试改为：before 拒绝后模拟直接写，after 报 `patch-direct-unprotected`。
  - 重写 after-patch 一组（4 个测试）：目标 == 拟议改为断言 `patch-direct-unprotected`、`protected: false`、无收据、理由含 “never receives a receipt” 与 “NOT recoverable”，并断言 `attachResultMetadata` 挂的是新 coverage；重推导（无 pending）同理；mismatch 与 error 状态测试按新口径调整（before 已拒绝，after 仍报告未保护无收据）。
  - 新增确定性 T0–T4 回归 2 个（新 describe `FIX-R1 — T0–T4 adapter race regression`）：
    - (a) 合规流（`patch`）：read 抓 B → `before(patch A)` 抛拒绝、目标仍 == B → 人工写 H → 目标 == H（H 保留，因为补丁从未落地）；另断言 store 里 B 仍可恢复（快照字节 == B）。
    - (b) 流氓流（`apply_patch`，V1 名）：read 抓 B → `before(apply_patch A)` 抛拒绝 → 人工写 H → 直接写 A 模拟无视拒绝的工具 → after 报 `patch-direct-unprotected`、`protected: false`、无收据、理由明确报告未保护，且 store 里 B 仍可恢复。
  - 插件 README 测试标题由 “patch residual window” 改为 “patch refusal (FIX-R1)”；断言本身不变（README 仍含 `read` / `write` / `patch` / `bash` / `MCP` / `NOT protected`，全部通过）。
  - `write` / `edit` 全流程测试与插件 wiring 测试（`registerPatchRaceHooks` / `createPatchRacePlugin`）未改动，保持通过。
- **诚实记录的局限（测试注释与 `KNOWN_LIMITATIONS.md` §2 均写明，不得声称能恢复 H）：**流氓流里 H 无法恢复——store 只存基线 B，从无 H（H 是基线捕获后在 PatchRace 之外写的）。FIX-R1 保证的是合规工具永远造不出这次丢失（补丁在运行前就被拒绝）；无视拒绝的工具超出 hook 能强制的范围，after-hook 会如实报未保护、无收据，绝不以收据掩盖丢失。

## 验收命令（本分支实测，2026-12-03）

```bash
npm run typecheck                              # exit 0
npx vitest run tests/unit/adapters/opencode.test.ts   # 65/65（冻结时该文件 63，+2 为新增 T0–T4 回归）
npm test                                       # 378/378（16 文件；冻结时 376/376）
npm run repro:100                              # 100/100，LOST 0
```

## 完成定义

- 两个 T0–T4 回归测试通过，且覆盖 `patch` 与 `apply_patch` 各至少其一（(a) 用 `patch`，(b) 用 `apply_patch`）；
- 旧的 “verified 发收据” 断言全部改写，全仓 `grep applied-verified` 在测试里零命中；
- 全量 378/378，typecheck 0，`write` / `edit` 流程无退化。

## 失败回退

回退到 BASE_COMMIT `34fadf9`；不恢复旧的收据断言。
