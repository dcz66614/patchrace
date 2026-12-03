# P037 PatchRace — FIX-R1 独立源码审查报告

- **TASK_ID:** P037-FIX-R1（独立审查；审查者与 FIX-R1 施工者不同会话、此前未参与施工）
- **审查对象：** 分支 `fix-r1`，提交 `41e06b1`（`FIX-R1-01/02: refuse OpenCode patch/apply_patch direct writes (R1 P0-01); add T0-T4 adapter race regression`），base `34fadf9`
- **审查时 HEAD：** `41e06b1331194785bebe35142cff2cd818e529eb`（`fix-r1`）
- **审查对象核对：** `git diff 34fadf9 41e06b1 --stat` 共 13 个文件（见 §9）；审查期间无新合入；工作树 tracked 文件干净（门禁重跑产生的 `fixtures/schedules/INDEX.json` 的 `generatedAt` 改动已 `git checkout` 恢复，见 §8）。
- **审查日期：** 2026-12-03（UTC）
- **审查标准：** R1 裁决全文 `~/workspace/P037_FINAL_REVIEW_R1_VERDICT.md` §2（P0-01）、§6（返工任务 FIX-R1-01～07）+ 冻结项目书 `01_spec/PROJECT_BOOK.md` §9.2、§13.2 + `IMPLEMENTATION_PLAN.md` §5 T009（以新增修正案 `01_spec/SPEC_AMENDMENT_A_OPENCODE_PATCH_REFUSAL.md` 记录的偏离为准）
- **审查结论：P0 0 项；P1 0 项；P2 6 项（全部非阻断，均已明确处置：文档/测试补记 3 项 + 已披露的架构残留 1 项 + 重冻必做 2 项）。P0-01 已消除（合规工具路径），可进重新冻结。**

---

## 1. 审查方法

1. 先读原文：R1 裁决全文 §2、§4、§6；`reviews/T013_REVIEW.md`（审查深度与格式的对照）；`fixes/FIX-R1-01-opencode-patch-refusal.md`、`fixes/FIX-R1-02-adapter-race-regression.md` 两张任务卡。
2. 逐项实测，不采信施工员的口头结论：`src/adapters/opencode-v2.ts` 全文通读（重点为 before/after 的 patch 分支、pending 解析、收据路径）；`tests/unit/adapters/opencode.test.ts` 的 patch 重写 + 新增 T0–T4 回归逐断言核对；其余 11 个改动文件逐一 diff 核对。
3. 全仓 grep 审计：`TOOL_APPLIED_VERIFIED`、`applied-verified`、`patch-staged`、`residualWindow`、`protected: true`（经 `infoBase` 的 `prot` 参数逐处核对）、`patch-direct`、`buildReceipt` 的残留与调用点。
4. 门禁亲自重跑（数字以本审查实测为准，见 §8）：typecheck、全量、repro:100、test:race、verify:docs、build、verify:release、verify:handoff；并用 `git worktree` 另建临时目录检出干净 `34fadf9` 复跑 `verify:handoff`，核实“修复前已失败”的说法（见 §8 与 P2-R1-01）。
5. 祖先链核对：`git diff 34fadf9 41e06b1 --stat` 逐项 + 冻结文件（`01_spec/PROJECT_BOOK.md`、`01_spec/IMPLEMENTATION_PLAN.md`、`07_release/`）零改动核对。

---

## 2. 逐文件覆盖表（13/13 改动文件，100%）

| # | 文件 | 改动 | 结论 | 备注 |
|---|---|---|---|---|
| 1 | `src/adapters/opencode-v2.ts` | +329/−320 行（净约 −160 行旧 patch 路径） | **PASS** | 见 §3.1：P0-01 消除的全部六个核对点均通过 |
| 2 | `tests/unit/adapters/opencode.test.ts` | patch 测试重写 + 新增 T0–T4 回归 2 个（63 → 65） | **PASS**（P2-R1-02 测试缺口 1 处） | 见 §3.2；断言真实，非只测拒绝本身 |
| 3 | `01_spec/SPEC_AMENDMENT_A_OPENCODE_PATCH_REFUSAL.md` | 新增 47 行 | **PASS** | 偏离条款、原因、范围准确；冻结文件一字未动（见 §3.4） |
| 4 | `KNOWN_LIMITATIONS.md` | §1/§2/§10 改写 | **PASS** | §2 的“FIXED”与 H 局限均诚实（见 §3.4） |
| 5 | `README.md` | 表格 + 拒绝说明 + patch 条目 | **PASS** | 残留的 `TOOL_APPLIED_VERIFIED` 一处为 v1.0.0 历史句 |
| 6 | `SECURITY.md` | §47、§134 附近改写 | **PASS** | 口径与代码一致 |
| 7 | `.opencode/plugins/patchrace/README.md` | patch 节改写为拒绝口径 | **PASS** | 全文已通读；无现行语义残留 |
| 8 | `.opencode/plugins/patchrace/index.ts` | 仅模块头注释 13 行 | **PASS** | 无行为改动；委托关系不变 |
| 9 | `scripts/verify-docs.mjs` | 锚点 2 处 | **PASS** | README 锚点改为拒绝口径；KNOWN_LIMITATIONS 的 `TOOL_APPLIED_VERIFIED` 锚点保留作历史记录，合理 |
| 10 | `fixes/FIX-R1-01-opencode-patch-refusal.md` | 新增任务卡 | **PASS**（P2-R1-01 数字 1 处） | 缺陷/范围/验收与实际改动一致；“修复前 4 项”与实测不符 |
| 11 | `fixes/FIX-R1-02-adapter-race-regression.md` | 新增任务卡 | **PASS** | 范围与 H 局限的诚实记录准确 |
| 12 | `03_tasks/TASK_INDEX.md` | +2 行 | **PASS** | 两行内容与实测一致；旧 T009 记录①已在 FIX-R1-01 行内标注过时 |
| 13 | `06_runtime_evidence/fix-r1-plugin/FIX-R1-04-LOG.md` | 新增日志 | **PASS**（P2-R1-04） | PARTIAL 披露诚实完整；P2-11 仍未解决、非阻断 |

未改动文件抽查：`src/adapters/claude-code.ts`（不在 diff 内，grep 确认无 `patch-direct*` 引用）、`src/core/`、`src/commit/`、`src/cli/`（均不在 diff 内）；`07_release/` 冻结包零改动（`git diff` 0 行，且 `verify:handoff` 检查 5/6/7 全过：ZIP 成员集 = manifest，218/218 哈希通过）。

---

## 3. P0-01 消除核对（逐项实测）

### 3.1 (a) before-hook：patch 与 apply_patch 是否都在任何 staging/check 之前抛拒绝

**通过。** `handleExecuteBefore`（`src/adapters/opencode-v2.ts` L1098–1125）：分派进 `tool === "patch" || tool === "apply_patch"` 分支后，第一条语句即 `throw refusal("patch-direct-refused", ...)`。此前只做 workspace `stat` + `openStore`（不读快照、不解析 patchText、不 staging、不 check、不写 pending）。旧的整段解析 → 单文件校验 → 快照查找 → `applyPatchSectionToBase` → stage + check 代码已全部删除。两个名字共用同一分支（`tool` 变量原样带入拒绝对象，测试分别断言 `tool` 为 `patch` 与 `apply_patch`）。拒绝理由明说“无法重定向到暂存文件、故不受保护，改用 write/edit”，且写明“The target was not touched”。

### 3.2 (b) after-hook：目标 == 拟议时是否确实不再发收据、不再 protected:true（pending 与无 pending 两条路）

**通过。** `handleExecuteAfter` 的 patch 分支（L1524–1645）：

- 两条路汇合：有 pending 时取 `pending.proposedSha256` / `pending.patchId`；无 pending 时从事件 `patchText` + base 重推导（`parseOpenCodePatch` → `applyPatchSectionToBase` → `patchIdFor`），随后**共用同一组**后续分支（status error → target 不可读 → `target == base` → `target != proposed` → `target == proposed`）。改一处即覆盖两条路——修正案 §3.2 的说法属实，本审查逐行核对了汇合点（L1596 之后无第二条收据分支）。
- `target == proposed` 分支（L1621–1645）返回 `infoBase(tool, "execute.after", "patch-direct-unprotected", false)`，`receipt` 字段未设置（`OpenCodePatchRaceInfo.receipt` 为可选字段，返回对象无此键；测试断言 `receipt` 为 `toBeUndefined()`）；`buildReceipt` 的 import 已从本文件删除，全仓 grep 确认本文件内无 `buildReceipt` 调用。
- 两条路的测试均已改写并通过：有 pending 路（旧“目标 == 拟议即 verified”测试，现断言 `patch-direct-unprotected` + `protected: false` + 无收据 + 理由含 “never receives a receipt” 与 “NOT recoverable”）；无 pending 重推导路（旧“无 pending 亦 verified”测试，现断言同上）。

### 3.3 (c) no-write-observed 保留 protected:true 是否合理

**合理，附 P2-R1-02。** patch 分支的 `target == base` 分支（L1604–1610）返回 `no-write-observed`、`protected: true`、无收据。语义：目标仍持有基线，**没有任何字节被改动**，故无内容可丢失；这与接口注释中 `protected` 的定义（“守卫已执行：……或无操作被识别”）一致。合规流程下该分支意味着工具服从了拒绝、什么都没写。唯一理论反例需要同时满足三个条件：流氓工具无视拒绝 + 补丁恰好把 H 的每一处改动精确还原为基线字节（revert-patch）+ H 存在——此时 after-hook 会把“目标 == base”误读为“什么都没发生”。该组合极度牵强（且丢失本身是一次显式的还原写），不构成 P0/P1；但该分支是 patch 路径上**唯一**仍可返回 `protected: true` 的地方，却没有任何回归测试钉住它（见 P2-R1-02）。

### 3.4 (d) 是否还存在任何能让直接 patch 写拿到 TOOL_APPLIED_VERIFIED 或 protected:true 的路径

**不存在（已全仓扫）。**

- `TOOL_APPLIED_VERIFIED`：`grep -rn` 在 `src/`、`scripts/`、`tests/`、`.opencode/` 内**零命中**；全仓剩余命中全部是历史/文档句（模块头“v1.0.0 … with a TOOL_APPLIED_VERIFIED receipt”、修正案、KNOWN_LIMITATIONS §2 历史段、README/插件 README 的 “In v1.0.0 this was …” 句、任务卡与 TASK_INDEX 的旧记录）。`src/core/types.ts` 与 `src/core/receipt.ts` 内亦无该 decision 字面量（收据 decision 由 `buildReceipt` 调用方传入；唯一曾传入它的调用点即本文件已删的 patch 分支）。
- `applied-verified` / `patch-staged` / `residualWindow`：`grep -rn` 在 `src/`、`tests/`、`scripts/`、`.opencode/` 内**零命中**（与 FIX-R1-01 卡的说法一致）。
- `protected: true`：本文件内经 `infoBase(..., prot)` 逐处核对，共 8 处：read-baseline（L1064，读基线）、noop-identical（L1221，write/edit 无操作）、staged-redirect（L1300，write/edit 重定向）、no-write-observed ×2（L1606 patch、L1670 write/edit）、commit-refused ×2（L1731、L1765，write/edit 提交被拒但收据记录拒绝、目标未动）、committed（L1758，write/edit 原子提交成功）。**patch 可达的仅 L1606 一处**（见 (c)）；其余均为 write/edit 或 read 路径。Claude 适配器不受影响（不在 diff 内）。
- `SUPPORTED_OPENCODE_TOOLS` 仍含 `patch`/`apply_patch`：正确且必需——它们必须走到拒绝分支；若移出列表，`classifyTool` 会将其判为 unsupported 而走**放行 passthrough**，正是 R1 P0-01 的漏洞本身。注释（L205–211）已写明此原因。

### 3.5 (e) pending state 是否还残留 patch-direct 路径

**无残留。** `OpenCodePendingRecord.redirectKind` 的类型已收窄为字面量 `"staging-path"`（L372–376，附注释“no patch pending record is ever created”）；`state.pending.set` 仅有一处（L1314，write/edit READY 路径）。before-patch 测试断言拒绝后 `state.pending.size === 0`。`patchId` 字段仍在 pending 记录上，但那是 write/edit 的已 stage 补丁 id（after-hook 提交路径使用），不是 patch-direct 的悬空 id。after-hook patch 分支读 `pending?.proposedSha256` 的那条路现已**实际不可达**（patch 的 before 永远抛，无人写入 patch pending；只有与 write/edit 的 key 撞车时才可能读到——见 P2-R1-06），且即使读到也汇入同一组 `protected: false` 分支，构不成漏报。

### 3.6 (f) write/edit 重定向 + 提交路径是否未退化；Claude 适配器是否受影响

**未退化。** diff 显示 write/edit 的 stage + check + 重定向（L1213–1310）与 after-hook 提交路径（L1647 起）除注释与一行“Patch never reaches here”说明外**零逻辑改动**；`redirectKind` 收窄是类型层面的（write/edit 本就只用 `"staging-path"`）。Claude 适配器文件不在 diff 内。全量 378/378 通过，其中 write/edit 全流程、stale 拒绝、direct-write bypass、插件 wiring 测试均在内（opencode 单文件 65/65，本审查实测）。

---

## 4. 问题清单

### P1：0 项

### P2 清单

| 编号 | 级别 | 内容 | 处置 |
|---|---|---|---|
| P2-R1-01 | P2 | FIX-R1-01 任务卡称“`verify:handoff` 在修复前已失败（4 项）”，与实测不符。**复现：** 本审查用 `git worktree` 建干净 `34fadf9` 目录，补齐 `dist/patchrace-1.0.0.zip`（621,979 B，冻结包原物）与缺失的证据文件后复跑：**3 项**失败（TASK_INDEX size 16316→16534、TASK_INDEX SHA-256、`files modified vs freeze commit` 一项列出 TASK_INDEX + REVIEW_INDEX + REVIEW_PACK_01）。裸 worktree（缺 ZIP 与证据）跑出 7 项（3 真 + 4 缺文件 artifact），亦非 4。TASK_INDEX 行内“其中 2 项为修复前已存在”只数了 TASK_INDEX 自身的 size+SHA 两项，漏了第三项（modified-files bullet 也含 TASK_INDEX）。**实质无影响：** “修复前已失败、且失败全是锚点不匹配”的结论本身正确（见 §8）；错的只是数字。 | **修复任务（纯文档）：** 把卡内 “4 项”改为 “3 项”，并写明第三项是 modified-files bullet（含 REVIEW_INDEX / REVIEW_PACK_01 两份重冻后改动的文件）。重冻前改，不阻断。 |
| P2-R1-02 | P2 | patch 分支 `no-write-observed`（目标仍 == base → `protected: true`）**没有任何回归测试**。它是 patch 路径上唯一仍可返回 `protected: true` 的分支（见 §3.3），一旦未来改动误翻其 `prot` 参数或前置条件，没有测试会响。另见 §3.3 的 revert-patch 理论反例：测试应把“目标 == base ⇒ 无写入、无收据、protected:true”的语义钉死。 | **修复任务（测试）：** 补 1 个测试：before(patch) 拒绝 → 不写目标 → after 事件（target == base）→ 断言 coverage `no-write-observed`、`protected: true`、`receipt` 为 undefined。重冻前补，不阻断（语义本身正确）。 |
| P2-R1-03 | P2 | **流氓工具的 H 丢失仍不可恢复——保证范围是“合规工具”，不是“任何工具”。** R1 §2.6(5) 要求回归“确认 H 始终保留或可恢复”，R2 检查点 (3) 同问。实际：合规流（拒绝后补丁不落地）H 保留于目标文件 ✓（新回归 (a) 已断言）；流氓流（无视拒绝直接写 A）H 被覆盖且**无法恢复**——store 只有基线 B，从无 H（新回归 (b) 如实断言目标 == A，并以注释写明 H 不可恢复）。hook 架构内无解（hook 无法强制阻止一个无视它的工具写盘；文件系统级强制超出 v1.0 范围）。 | **接受为已披露的架构残留，不派产品任务。** 但 R2 材料必须明说保证范围是合规工具：修正案 §3.5、KNOWN_LIMITATIONS §2、测试注释三处已写明；重冻时的 REVIEW_PACK 不得把 (b) 写成“H 可恢复”。 |
| P2-R1-04 | P2 | P2-11（未在真实 OpenCode 服务器运行）**仍未解决**。FIX-R1-04-LOG.md 诚实记为 PARTIAL：只做到 Node 级 hook 接线验证（65/65 测试覆盖）与入口静态形状断言；未执行 `opencode` 二进制、未加载 `@opencode/plugin`、未拉起真实服务器——原因是查询该包详情的 exec 结果触发系统执行风险检查，通知要求不得运行/加载/引用，按通知停下；且即使放行仍需模型后端与项目会话，本机无此配置。披露完整，未伪造。 | **接受为已知限制，非阻断（与 R1 §4 判定一致）。** 是否在放行环境补跑，由总控在 R2 前决定；不得在 REVIEW_PACK 里写成“已在真实服务器验证”。 |
| P2-R1-05 | P2 | R1 返工项 FIX-R1-05（九份 T014-FIX02 原始日志归档到 Drive）、FIX-R1-06（REVIEW_PACK §5 的 ZIP 成员说明与实际一致）、FIX-R1-07（四份 HTML 演示报告证据）**不在本分支内**。修正案 §4 已明说“重新冻结是总控的后续步骤，不在本修复分支内做”——这三项只能在重冻（新 ZIP / manifest / SHA256SUMS / REVIEW_PACK）时做，本分支无权做。 | **重冻必做，非本分支缺陷。** 重冻时须逐项核销：九份日志可读取并归档；REVIEW_PACK 不再声称 ZIP 含 manifest.json 与 SHA256SUMS（R1 §4 指出的文档不一致）；四份 HTML 报告可审阅。R2 前未完成则 R2 仍会 FAIL 在证据项上。 |
| P2-R1-06 | P2 | after-hook patch 分支读 `pending?.proposedSha256` / `pending?.patchId` 的那条路现已**实际不可达**（patch 的 before 永远抛，从不写 pending），属于死代码；且在事件 key 与某 write/edit pending 撞车时，会借用那次 write 的提案哈希作比较——本审查已核：撞车时仍汇入同一组 `protected: false` 分支（除 target == base 的 no-write-observed 外），构不成漏报；且 patch after 事件的 `relativePath` 优先从 patchText 的 `*** Update File:` 头解析（L1463–1481），唯一 pending 回退（P2-08）只在 patchText 无法解析时才触发，且回退只定路径、不把记录赋给 `pending` 变量，故不会借用错误的提案哈希。 | **可选清理，不阻断。** 重冻时可删去 patch 分支的 pending 读取（只走重推导），或留作防御并补注释说明其不可达；任选其一，不得改行为。 |

---

## 5. 任务卡与 TASK_INDEX 逐项裁决

| 项 | 裁决 |
|---|---|
| FIX-R1-01（P0-01 消除） | **通过。** before 一律拒绝（§3.1）；after 永不发收据（§3.2）；死代码清理完整（§3.4）；文档同步 7 处一致（§7）。唯一瑕疵是卡内 “修复前 4 项”数字错误（P2-R1-01）。 |
| FIX-R1-02（T0–T4 回归） | **通过。** 两回归真实覆盖 R1 关键序列（§6 详述）；H 不可恢复的局限已如实写进测试注释与 KNOWN_LIMITATIONS §2；opencode 65/65、全量 378/378。唯一缺口是 no-write-observed 无测试（P2-R1-02）。 |
| FIX-R1-04（真实插件验证日志） | **PARTIAL，诚实。** 见 P2-R1-04；未伪造任何运行记录。 |
| R1 §6 其余返工项（05/06/07） | **不在本分支，重冻必做**（P2-R1-05）。 |
| T009 原完成定义“单文件显式写入被保护” | **已偏离并记录在案。** 修正案 §1/§3/§4 逐条写明偏离条款（IMPLEMENTATION_PLAN §5 T009）、原因（PROJECT_BOOK §9.2、§13.2）、新行为与适用范围（仅 write/edit）；冻结文件一字未动（`git diff 34fadf9 41e06b1 -- 01_spec/PROJECT_BOOK.md 01_spec/IMPLEMENTATION_PLAN.md 07_release/` 为 0 行）。 |
| T013 的 P2-10（原残留窗口） | **已关闭，不再是已知限制。** KNOWN_LIMITATIONS §2 标题改为 “FIXED in FIX-R1 (was the residual window…)”，正文如实记 v1.0.0 行为与 R1 升级理由；§1 与 §10 的引用口径已同步。 |

---

## 6. T0–T4 回归是否真覆盖（逐断言核对）

新增 describe `FIX-R1 — T0–T4 adapter race regression`，2 个测试，均使用真实 handler 调用（非 mock 断言）：

- **(a) 合规流（`patch`）：** T0 `before(read)` 断言 `read-baseline` 且 `baseSha256 == sha256(B)`；T1 `before(patch A)` 断言抛 `OpenCodeHookRefusal`、coverage `patch-direct-refused`、目标仍 == B；T2 人工写 H（`HUMAN_CLEAN_TEXT`）；T3–T4 断言目标 == H（补丁从未落地）、store 快照字节 == B 且 `baseSha256 == sha256(B)`。**真实覆盖：** 断言链包含拒绝、目标未变、H 保留、B 可恢复四件事，不是只测了拒绝本身。
- **(b) 流氓流（`apply_patch`，V1 名）：** T0 读 B；T1 `before(apply_patch A)` 断言拒绝、coverage `patch-direct-refused`、`tool == "apply_patch"`；T2 人工写 H；T3 直接写 A 模拟无视拒绝的工具，断言目标 == A（H 已丢，测试不粉饰）；T4 after 事件（`tool` 改写为 `apply_patch`、input 带 V1 patchText）断言 `protected: false`、coverage `patch-direct-unprotected`、`receipt` undefined、理由含 “never receives a receipt”；随后断言 store 快照仍 == B（B 可恢复），目标 == A。注释明确写明 H **不可恢复**（store 只有 B），与 KNOWN_LIMITATIONS §2 一致。**真实覆盖：** 断言链包含拒绝、H 被覆盖的事实、after 不认证无收据、B 可恢复。
- 其余 patch 测试重写（before 一组 7 个、after 一组 4 个）全部按新口径改写：旧的 `patch-staged` / `applied-verified` / `TOOL_APPLIED_VERIFIED` / `residualWindow` 断言已全部删除，全仓 grep 零命中；`write` / `edit` 全流程与插件 wiring 测试未改动（FIX-R1-02 卡说法属实，本审查 diff 核对）。

---

## 7. 文档诚实性

- `README.md` / `SECURITY.md` / `KNOWN_LIMITATIONS.md` / 插件 README：`npm run verify:docs` PASS（54 包、T010 100/100 LOST 0、T001 8/8），本审查实测（见 §8）。剩余的 `TOOL_APPLIED_VERIFIED` / `residual window` 字样全部带 v1.0.0 历史限定（“In v1.0.0 this was …”、“was the residual window”），无一处仍以现行语义宣称 patch 受保护。
- `KNOWN_LIMITATIONS.md` §2：标题 “FIXED in FIX-R1” 准确（不是已知限制了）；H 局限（流氓工具、无视拒绝、H 不可恢复、store 只有 B）诚实；§10 的覆盖范围句已同步改为“a direct OpenCode `patch` write by a tool that ignored the before-hook refusal (§2 — reported unprotected, never hidden, but the overwritten human version is not recoverable)”。
- `SECURITY.md`：patch 条目改为拒绝口径；§134 附近“former OpenCode `patch` residual window (T009; closed in FIX-R1 …)”准确。
- `scripts/verify-docs.mjs`：README 锚点由 `residual window` 改为 `patch direct writes are refused`，合理；KNOWN_LIMITATIONS 的 `TOOL_APPLIED_VERIFIED` 锚点保留——§2 仍以历史记录形式记载该收据 wording，锚点仍通过（verify:docs PASS 实测）。
- `01_spec/SPEC_AMENDMENT_A_OPENCODE_PATCH_REFUSAL.md`：偏离条款引文与 T009 原文一致（本审查对照 `IMPLEMENTATION_PLAN.md` §5 T009 核对：目标句与完成定义句逐字相符）；原因锚定 PROJECT_BOOK §9.2（0 次）与 §13.2；范围写明不动的文件与重冻待办；门禁数字与本审查实测一致（§8）。
- `docs/`（ARCHITECTURE / INTERFACES / TEST_MATRIX）：grep 无关于 patch 保护的过时宣称。
- 唯一文档瑕疵：P2-R1-01（“4 项”数字）。

---

## 8. 验收命令与实测结果（数字以本审查实测为准）

本审查在 `fix-r1`（`41e06b1`）上亲自重跑；每次跑后 `git checkout -- fixtures/schedules/INDEX.json` 恢复（`repro:100` 与 `verify:release` 会重写其 `generatedAt`，内容不变；恢复后 tracked 树干净）。

| 命令 | 结果 | 备注 |
|---|---|---|
| `npm run typecheck` | exit 0 | `tsc --noEmit` 零错误 |
| `npm test`（全量） | **378/378**，16 文件，exit 0 | 冻结时 376/376，+2 为 FIX-R1-02 新回归；与施工员说法一致 |
| `npx vitest run tests/unit/adapters/opencode.test.ts` | **65/65**，exit 0 | 冻结时 63，+2 为新回归；与 FIX-R1-02 卡一致 |
| `npm run repro:100` | **100/100**，LOST 0，exit 0 | 证据 `06_runtime_evidence/t010-race/run-2026-12-03T01-53-22-917Z/repro-100.json`；`metrics.lostHumanContent = 0`，`result: "PASS"`（本审查直接读 JSON 核对，非采信日志行） |
| `npm run test:race` | **2/2**，exit 0 | |
| `npm run verify:docs` | PASS（54 包、T010 100/100、T001 8/8），exit 0 | |
| `npm run build` | exit 0 | `tsc` + launcher |
| `npm run verify:release` | **PASS**，exit 0 | 依次 typecheck + 全量 378/378 + repro:100 100/100 + test:race 2/2 + verify:docs + build |
| `npm run verify:handoff` | **FAILED（19 项），exit 1** | **预期，全部是锚点不匹配**（见下） |

`verify:handoff` 19 项分解（本审查实测，与 FIX-R1-01 卡一致）：9 个文件各 size + SHA-256 两项 = 18 项（插件 README、插件 index.ts、TASK_INDEX、KNOWN_LIMITATIONS、README、SECURITY、verify-docs.mjs、opencode-v2.ts、opencode.test.ts——恰为 diff 的 9 个源码/文档文件）；+ 1 项 `files modified vs freeze commit 7faeb28`（列出上述 9 个 + REVIEW_INDEX.md + REVIEW_PACK_01.md）。检查 5/6/7 全过：ZIP 成员集 = manifest（218 文件）、218/218 ZIP 成员哈希通过——**冻结的 ZIP 本身完好，本分支未碰 `07_release/`**。重冻后锚点更新即消失。

**“修复前已失败”核实（本审查独立复现）：** `git worktree add /tmp/p037-clean34 34fadf9`，补齐 `dist/patchrace-1.0.0.zip`（冻结包原物 621,979 B）与缺失的证据文件后复跑 `verify:handoff`：**FAILED（3 项），exit 1**——TASK_INDEX size 16316→16534、TASK_INDEX SHA-256、`files modified` bullet（TASK_INDEX + REVIEW_INDEX + REVIEW_PACK_01）。结论：**修复前确实已失败，且失败全是锚点不匹配**（T014-FIX02 验证提交 `34fadf9` 在冻结后改了 TASK_INDEX 一行及两份 review-pack 文件）；但施工员卡内的数字 “4 项”与实测的 **3 项**不符（见 P2-R1-01）。裸 worktree（不补 ZIP 与证据）会跑出 7 项，其中 4 项是缺文件 artifact，不得计入。worktree 已删除（`git worktree remove --force`），主工作树仍在 `41e06b1`。

---

## 9. 本次改动（`git diff 34fadf9 41e06b1` 核对）

- **13 个文件，单提交 `41e06b1`，祖先链干净：** `git log 34fadf9..41e06b1` 仅 1 个提交；`--stat` 逐项核对：`src/adapters/opencode-v2.ts`、`tests/unit/adapters/opencode.test.ts`、`01_spec/SPEC_AMENDMENT_A_OPENCODE_PATCH_REFUSAL.md`（新增）、`KNOWN_LIMITATIONS.md`、`README.md`、`SECURITY.md`、`.opencode/plugins/patchrace/README.md`、`.opencode/plugins/patchrace/index.ts`、`scripts/verify-docs.mjs`、`fixes/FIX-R1-01-opencode-patch-refusal.md`（新增）、`fixes/FIX-R1-02-adapter-race-regression.md`（新增）、`03_tasks/TASK_INDEX.md`（+2 行）、`06_runtime_evidence/fix-r1-plugin/FIX-R1-04-LOG.md`（新增）。**无夹带**：无 `07_release/`、无 `01_spec/PROJECT_BOOK.md`、无 `01_spec/IMPLEMENTATION_PLAN.md`、无 `src/core/`、`src/commit/`、`src/cli/`、无 `src/adapters/claude-code.ts`、无 T001–T012 证据目录。
- **审查者改动：** 仅本文件 `reviews/FIX-R1_REVIEW.md`（审查交付物）；施工分支只读，未改任何生产源码、测试与文档。门禁重跑产生的新证据目录（`06_runtime_evidence/t010-race/run-2026-12-03T01-53-22-917Z/` 等）为 untracked，与既往 run 目录同类，未提交。

---

## 10. 重冻必做（进入重新冻结前须核销，非本分支缺陷）

1. P2-R1-01：FIX-R1-01 卡 “4 项”→“3 项”（附第三项说明）。
2. P2-R1-02：补 patch `no-write-observed` 回归测试 1 个。
3. P2-R1-05：R1 返工项 05（九份 T014-FIX02 原始日志归档到 Drive 可读取）、06（REVIEW_PACK 不再声称 ZIP 含 manifest.json 与 SHA256SUMS）、07（四份 HTML 演示报告可审阅）。
4. P2-R1-04：总控决定是否在放行环境补跑真实 OpenCode 服务器验证；不跑则 R2 材料继续披露 P2-11。
5. P2-R1-03：REVIEW_PACK 不得把流氓流写成“H 可恢复”；保证范围写明“合规工具”。
6. 重新冻结：新 ZIP / manifest / SHA256SUMS / REVIEW_PACK（R2 材料），`verify:handoff` 须重新 PASS；冻结时 `TASK_INDEX.md` 不得再有冻结后改动（本次 19 项里有 2 项即源于此）。

---

## 11. 审查本身的局限（KNOWN_LIMITATIONS of this review）

- 无 Windows 真机：Windows 路径只审了门禁代码（与 T013 一致，本分支未动该路径）。
- 未实跑真实 OpenCode 服务器：与 P2-11 同因；本审查的覆盖结论建立在 handler 级合成 fixture replay（65/65）与逐行代码审查上，与 T013 的局限相同。
- 未实跑真实 Claude Code hook 环境：Claude 适配器未动，不在本次审查范围内。
- 测试文件未逐行重读全部 378 个测试：opencode 测试文件（65 个）逐断言核对；其余文件以全量通过 + diff 范围（仅 opencode 测试文件改动）为据。
- 审查期间未接受新合入：审查对象为 `41e06b1` 冻结的树；工作树 tracked 文件干净。

---

## 12. DONE_DEFINITION 对照

| 完成定义 | 状态 |
|---|---|
| P0-01 消除（合规工具路径） | ✅ before 双名拒绝 + after 永不发收据/永不 protected:true（pending 与重推导两路同分支）；全仓无 `TOOL_APPLIED_VERIFIED` / `applied-verified` / `patch-staged` / `residualWindow` 现行语义残留；无 patch-direct pending 记录 |
| T0–T4 回归真覆盖 | ✅ 合规流与流氓流各 1 个，断言链完整；H 不可恢复已诚实披露 |
| P0 清零 | ✅ P0 0 项 |
| P1 清零 | ✅ P1 0 项 |
| P2 有明确处置 | ✅ 6 项：文档/测试补记 2 项（P2-R1-01、P2-R1-02）+ 已披露架构残留 1 项（P2-R1-03）+ 未解决披露 1 项（P2-R1-04）+ 重冻必做 1 项（P2-R1-05）+ 可选清理 1 项（P2-R1-06） |
| 门禁亲自重跑 | ✅ typecheck 0、全量 378/378、repro:100 100/100 LOST 0、test:race 2/2、verify:docs PASS、build 0、verify:release PASS；verify:handoff 19 项失败全系锚点不匹配（预期），且修复前已失败已独立复现（3 项） |
| 冻结规格与冻结包未动 | ✅ PROJECT_BOOK / IMPLEMENTATION_PLAN / 07_release 零改动；祖先链仅 13 文件、无夹带 |
| 审查者未改施工分支 | ✅ 唯一交付物为本审查报告 |

**总论：** R1 P0-01 的消除是真实的，不是文档粉饰：before-hook 在解析/暂存/检查之前就对 `patch` 与 `apply_patch` 一律抛拒绝，after-hook 在目标 == 拟议时报未保护、无收据，两条推导路径汇到同一分支；旧的收据、coverage 与 `residualWindow` 字段已从源码与测试中删净；两条 T0–T4 回归如实覆盖了合规流（H 保留）与流氓流（H 丢失但上报、不发收据），并把“H 不可恢复”写进了测试注释与 KNOWN_LIMITATIONS。门禁数字全部由本审查亲自重跑核实。剩余的 6 个 P2 均为非阻断（1 处卡内数字错误、1 处测试缺口、1 处已披露的 hook 架构残留、1 处未解决的真实服务器验证、3 项重冻时才能做的证据项、1 处可选死代码清理）。**VERDICT：可进重新冻结**——按 §10 核销重冻必做项后重新冻结并发 R2；R2 仍须重点核查重冻后的新包哈希、九份日志、四份 HTML 报告与真实服务器验证的决定。
