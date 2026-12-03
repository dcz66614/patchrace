# P037 PatchRace — REVIEW_PACK_02（独立终审包，v1.0.0，R2）

- **Release:** `patchrace-1.0.0`
- **Freeze commit (BASE_COMMIT):** `635fcee34c96d3d257e93bb27d488d3d0f65f426`
  （`635fcee`，“P037-T014-FIX-R1: re-freeze inputs after R1 P0-01 fix (FIX-R1-01/02 + P2 remediation); freeze-infra for 379-gate and REVIEW_PACK_02”；其父提交 `9383a21` 为 FIX-R1-P2 的 TASK_INDEX 补填提交）
- **Freeze date:** 2026-12-03 (UTC)
- **Package in this release:** `dist/patchrace-1.0.0.zip`
- **Manifest:** `07_release/manifest.json`（含逐文件 SHA-256、ZIP 自身哈希、测试数字）
- **Checksum file:** `07_release/SHA256SUMS`
- **Release file index:** `07_release/REVIEW_INDEX.md`
- **Review pack number:** 02（R2 终审包；R1 包为 REVIEW_PACK_01，裁决 FAIL，见 §6；R1 包仍在 ZIP 内与 Drive 上保留为历史记录）
- **License:** MIT. **Data:** synthetic fixtures only; no real user code, no telemetry,
  no network use at runtime.

本包的目标：**一个没读过本项目的人，仅凭本包 + 发布 ZIP + manifest，就能独立复核
v1.0.0 在 R1 修复后的全部验收结论。** 所有数字均为 2026-12-03 冻结当日在本机实测（T014-FIX-R1 重冻，见 §7），
不是计划数字。复核命令见 §8；哈希校验见 §1。本包取代 REVIEW_PACK_01 作为 R2 的终审材料；
REVIEW_PACK_01 仍保留，供对照 R1 的审查对象（冻结提交 `7faeb28`、ZIP SHA `6a1b3c1c…be1b4`）。

---

## 1. 如何校验本包（先做这一步）

```bash
# 1) 解包（ZIP 内以 patchrace-1.0.0/ 为前缀）
unzip dist/patchrace-1.0.0.zip
cd patchrace-1.0.0

# 2) 逐文件 SHA-256 全量校验（SHA256SUMS 在仓库 07_release/ 内；其路径为包内相对
#    路径，须在解包目录内执行；ZIP 内 REVIEW_PACK_02.md 本节即校验说明）
cd patchrace-1.0.0
sha256sum -c <仓库绝对路径>/07_release/SHA256SUMS   # 223 行全部 OK

# 3) ZIP 自身哈希（与 manifest.json 的 zip.sha256 对照）
sha256sum ../dist/patchrace-1.0.0.zip

# 4) 一键交接门禁（在仓库根执行；重算全部哈希、核对 ZIP 成员、核对冻结提交）
npm run verify:handoff    # 须 exit 0；任一失败即非零退出并点名失败项

# 5) 完整发布门禁（重跑 typecheck + 全量测试 + repro:100 + test:race + verify:docs + build）
npm run verify:release    # 须 exit 0

# 6) 祖先链独立验证（Git bundle，随本包同在 Drive 07_release 文件夹）
git bundle verify patchrace-1.0.0-fix-r1.bundle
git clone patchrace-1.0.0-fix-r1.bundle patchrace-check && cd patchrace-check
git log --oneline -8        # 冻结提交 635fcee 须在祖先链内
git rev-parse HEAD          # 应为打包后核验提交（见 manifest.json 与 §10）
```

`verify:handoff` 的检查清单（见 `scripts/verify-handoff.mjs` 文件头）：
manifest 字段与版本号、冻结提交存在性、全部文件的工作树哈希与字节数、
被追踪文件相对冻结提交零修改、ZIP 尺寸与哈希、ZIP 成员集合与 manifest
完全一致（无 `node_modules/`、`dist/`、`.git/`、`06_runtime_evidence/*/work/`
成员）、每个 ZIP 成员解包后哈希、SHA256SUMS 与 manifest 一致、
REVIEW_INDEX.md 表格与 manifest 一致、无占位标记、REVIEW_PACK 必备章节、
manifest 测试数字与冻结门禁一致（379/379、100/100、LOST 0、25/25、35/35、2/2）。

---

## 2. 项目书要点（PROJECT_BOOK.md 1.0.0，SPEC_FROZEN）

PatchRace 是一个**本地优先、跨 AI 编程工具的补丁写入一致性保护器**。
AI Coding Agent 依据旧文件生成补丁时，PatchRace 在写入前证明补丁对应的文件版本
是否仍然有效；文件已被用户、IDE 或另一代理修改时，拒绝盲目覆盖，给出三方冲突见证，
并保留可恢复的各方版本。

v1.0 正式范围（项目书 §0.3）：
- 单个 UTF-8 文本文件的一次补丁事务；
- `patchrace read` 或受支持适配器捕获的不可变基础快照；
- Git unified diff；SHA-256 基线核验；
- Git `apply` / `merge-file` 作为补丁应用和三方合并内核；
- 单文件原子替换/交换、被替换版本留存和提交后核验；
- Claude Code 与 OpenCode V2 两个明确适配器；
- 本地 CLI、JSON 结果和静态 HTML 冲突见证报告。

v1.0 不声称（项目书 §2.4、§3.2）：拦截任意 shell 命令、所有 MCP 插件、任意编辑器
扩展或任意文件系统写入；多文件原子事务；二进制文件；自动解决语义冲突；
自动选择“用户版”或“代理版”；自动 git commit/push；远程云同步。
适配器未覆盖的写入通道必须被使用者关闭、限制，或明确标为不受保护。

安全承诺的精确定义（项目书 §3.3）：“0 次人工修改被覆盖”在验收中定义为：
操作后，任何已写入的人工版本内容都必须仍在目标文件或 PatchRace 恢复区中可找回，
不得静默销毁。对正常 stale-base 拒绝，目标文件必须保持逐字节不变。
提交窗口内发生特殊竞态、若不能安全回滚，必须进入 `RECOVERY_REQUIRED`，
保留所有版本并明确告警，不得报告成功。

**FIX-R1 后的适用范围（R1 P0-01 修复，见 §6）：** 上述“0 次人工修改被覆盖”的保证，
对 OpenCode `patch` / `apply_patch` 而言只覆盖**合规工具**——before-hook 一律拒绝
直接 patch 写，服从拒绝的工具什么都写不了，人工版本 H 不会丢失；一个**无视拒绝、
直接写盘的流氓工具**造成的人工版本丢失仍不可恢复（store 只存基线 B，从无 H），
但 after-hook 会如实报未保护、无收据，绝不把这次写入伪装成已保护。保证范围的这条
边界见 KNOWN_LIMITATIONS.md §2、修正案 `01_spec/SPEC_AMENDMENT_A_OPENCODE_PATCH_REFUSAL.md` §3.5
与 §6 的 P2-R1-03。

退出码（项目书 §7.2）：0 APPLIED；10 STALE_BASE；11 CONFLICT；
12 UNSUPPORTED；13 PATH_REJECTED；14 RECOVERY_REQUIRED；20 INTERNAL_ERROR。
禁止提供 `--force`、`--ours`、`--theirs` 自动覆盖快捷方式。

---

## 3. 冻结规格锚点（承诺 → 项目书章节 → 实现 → 验证）

| 承诺 | 项目书章节 | 实现位置 | 验证（冻结当日实测） |
|---|---|---|---|
| 绝不无条件覆盖：stale 即拒、目标逐字节不变 | §3.3、§4.2、§9.2 | `src/cli/index.ts` performCheck；`src/commit/linux.ts` step-2 预检 | repro:100 stale 20/20；全量 379/379 |
| 三方见证：冲突区段 + 行号 + 三栏 | §4.3、§5.3、§10 | `src/core/merge.ts`、`src/core/witness.ts`、`src/report/html.ts` | 冲突识别 25/25；报告 19/19，0 外链 |
| 原子交换：不用 `hash → fs.writeFile` | §5.4（8 步）、§13.1 | `src/commit/linux.ts` 全事务经 renameat2 守卫交换；`native/linux/exchange.c` | T001 probe 8/8；T006 14/14；repro:commit-race 7/7 |
| 恢复：被置换版本留存、回滚、失败进 RECOVERY_REQUIRED | §3.3、§5.4 步骤 4–8、§7.1 | `src/commit/linux.ts` step-4 先落 recovery 再回滚 | repro:100 exchange-window 15/15、concurrent 10/10，LOST 0 |
| 能力探测须在真实目标文件系统上做，未知即 fail closed | §5.4 末段、§13.2 | `src/commit/capability.ts` 功能性探测 | probe 8/8；每次 apply 前重跑探测 |
| 单文件 / UTF-8 / 5 MiB / diff 1 MiB / 拒 binary/symlink/hardlink/rename/delete | §3.2、§5.2、§5.5 | `src/core/path-policy.ts`、`src/core/patch.ts`、`src/core/snapshot.ts` | path-policy 35/35（T002）；patch 35/35（含 T004-FIX01 新增 10） |
| 无 `--force/--ours/--theirs` | §4.4 | `src/cli/index.ts` FORBIDDEN_FLAGS（exit 20） | CLI 44/44（T007；后增至 48/48，FIX02） |
| 无 LLM/GPU/收费 API/账号/云/遥测 | §3.1、§12 | 全仓 grep 零网络调用；零运行时依赖 | T012 离线冒烟（`unshare -n`）通过；`npm ls --all` 干净 |
| state 目录 0700 / 文件 0600 | §12 | `src/storage/store.ts` | T013 实测 state 目录 0700、`base.bin` 0600 |
| 适配器不宣称未覆盖通道 | §0.3、§2.4、§3 | 两适配器 `protected:false` + `UNPROTECTED_CHANNELS` 明文 | claude 48/48；opencode 66/66 |
| OpenCode patch 直接写一律拒绝（FIX-R1） | §9.2、§13.2、修正案 | `src/adapters/opencode-v2.ts` before 拒绝 + after 永不发收据 | opencode 66/66；T0–T4 回归 2 个 + no-write-observed 回归 1 个 |
| 报告静态离线、无外链、无 XSS | §4.3、§10 | `src/report/html.ts` 转义 + fail-closed 校验 | T011 4 份 HTML 均 0 外链、0 原始 `<script` |
| 退出码与决策一致 | §7.2 | `src/core/types.ts` exitCodeForDecision + CLI 映射 | CLI 全流程 48/48 |

（此表以 T013 审查报告 §3 门禁锚定表为基线，数字更新到冻结当日实测；
FIX-R1 行新增，见 §6。）

---

## 4. 每任务验收证据索引

结果提交为 `03_tasks/TASK_INDEX.md` 记录值；全部任务 DONE 且经总控核验。
证据目录 `06_runtime_evidence/` 已在 git 中，不随 ZIP 附带大体积过程证据；
ZIP 内 `evidence/` 只收录索引与关键 JSON（见 §5）。FIX-R1 各行新增。

| 任务 | 名称 | 结果提交 | 验收（冻结前最后核验值） | 关键证据 |
|---|---|---|---|---|
| T001 | 环境发现与条件提交能力探测 | `67ed7e0` | `probe:commit` 8/8 PASS；Linux renameat2 真实可用；Windows NOT_TESTED | `06_runtime_evidence/t001-probe/result.json` |
| T002 | 接口、状态机和路径威胁模型 | `3d26dc1` | typecheck 0；path-policy 35/35；全量 35/35 | `03_tasks/TASK_INDEX.md` T002 行 |
| T003 | 快照、SHA-256 与本地存储 | `f87cf32` | snapshot/hash/storage 39/39；全量 74/74 | 同上 |
| T004 | Unified diff 验证与暂存应用 | `9cbdfd4` | patch 25/25；全量 99/99 | 同上 |
| T005 | 三方合并与冲突见证 | `5c5c48e` | merge/witness 45/45；全量 144/144 | 同上 |
| T006 | 原子提交、回滚与恢复提供器 | `609241e` | test:commit 14/14；repro:commit-race 7/7；全量 158/158 | `06_runtime_evidence/t006-commit/` |
| T007 | CLI、JSON 输出和退出码 | `c7d8a27` | test:cli 44/44；全量 202/202；build 0 | 同上 |
| T008 | Claude Code 适配器 | `8ae6f56` | adapters/claude 38/38；全量 240/240 | 同上 |
| T009 | OpenCode V2 适配器 | `2cf4fed` | adapters/opencode 57/57；全量 310/310 | 同上 |
| T004-FIX01 | hunk 解析器接受 `\ No newline` 末行标记 | `876c511` | patch 35/35；claude 41/41 | `03_tasks/TASK_INDEX.md` |
| T010 | 100 组确定性竞态回归与独立 Oracle | `b11c94a` | repro:100 100/100；test:race 2/2；全量 312/312 | `06_runtime_evidence/t010-race/` |
| T011 | 静态 HTML 冲突见证 | `4cc0a91` | report 19/19；全量 331/331；4 份 HTML 0 外链 | `06_runtime_evidence/t011-report/` |
| T012 | 隐私、许可证、运行文档 | `0a19417` | verify:docs PASS；`npm ls --all` 干净；五文档零占位标记；全量 331/331 | `06_runtime_evidence/t012-docs/` |
| T012-FIX01 | npm link 后二进制静默无输出 | `69ff2ff` | 链接调用 `--version`/`--help` 有输出；新测试 8/8；全量 339/339 | 同上 |
| T013 | 独立源码审查与修复 | `5433ff9` | 25/25 文件审查；P0 0、P1 3、P2 17；verify:release PASS；全量 339/339；repro:100 100/100 | `reviews/T013_REVIEW.md`；`05_reviews/REVIEW_INDEX.md` |
| T013-FIX01 | P1-01：diff 头计数误判合法 diff 为多文件 | `3320ffa` | 复现探针重跑通过；patch + path-policy 77/77；全量 364/364；repro:100 100/100 | `fixes/T013-FIX01-diff-header-false-positive.md` |
| T013-FIX02 | P1-02：陈旧 witness 使 READY 后 inspect 失败 | `58d8f35` | 复现全流程重跑：inspect2 exit 0、decision READY；test:cli 48/48 | `fixes/T013-FIX02-stale-witness-inspect.md`；`06_runtime_evidence/t013-fix02/manual-repro.log` |
| T013-FIX03 | P1-03：Claude 适配器入口链接调用静默 fail-open | `8cf2d2d` | 复现探针重跑：链接调用 690 字节 = 直接调用；新测试 7/7；claude 合计 48/48；全量 364/364 | `fixes/T013-FIX03-claude-adapter-entrypoint.md` |
| T013-FIX04 | P2-03：适配器误拒 `..foo` 文件名 | `088b443` | 复现探针重跑：两适配器 `..foo` → `"..foo"`、越界仍 null；adapters 110/110；全量 376/376 | `fixes/T013-FIX04-adapter-dotdot-filename.md` |
| T013-FIX05 | P2-04：KNOWN_LIMITATIONS §9 过期 + 补记接受项 | `7e946e9` | verify:docs PASS；五文档零占位标记 | `fixes/T013-FIX05-docs-known-limitations.md` |
| T013-FIX06 | P2-05：readSnapshot 不校验记录字段 | `296f536` | storage 24/24；全量 364/364；三类篡改均被拒 | `fixes/T013-FIX06-readsnapshot-validation.md` |
| T013-REVERIFY | 独立复审：P1/P2 修复落地核验 | —（复审，无新提交） | **VERDICT：可进 T014**；verify:release 全绿；全量 376/376；repro:100 100/100；三条 P1 复现命令全过；祖先链无夹带 | `03_tasks/TASK_INDEX.md` T013-REVERIFY 行 |
| T014 | 集成、冻结和发布证据 | （见 manifest.json，`ea065fe`） | 见 §7：全部验收命令 exit 0 | `06_runtime_evidence/t014-freeze/` |
| T014-FIX01 | 版本对齐 0.1.0 → 1.0.0 并重冻发布包 | （见 manifest.json，`21c9f60`） | 见 §7：全部验收命令 exit 0（重测） | `06_runtime_evidence/t014-fix01/` |
| T014-FIX02 | 修正 SECURITY.md 过时句（T013/T014“尚未发生”）并重冻发布包 | （见 manifest.json，`536e5cd`） | 见 §7：全部验收命令 exit 0（重测） | `06_runtime_evidence/t014-fix02/` |
| FIX-R1-01 | 修复 R1 P0-01：OpenCode patch/apply_patch 直接写入改为拒绝 | `41e06b1` | before 一律抛 `OpenCodeHookRefusal`（`patch-direct-refused`，目标零触碰）；after 对直接 patch 写永不发收据、报 `patch-direct-unprotected`、`protected: false`；`applied-verified` / `patch-staged` / `residualWindow` 已删，grep 零残留；新增修正案（T009 偏离） | `fixes/FIX-R1-01-opencode-patch-refusal.md`；`reviews/FIX-R1_REVIEW.md` §3 |
| FIX-R1-02 | 新增 T0–T4 适配器竞态回归（patch 拒绝 + 流氓流未保护报告） | `41e06b1` | 新增 T0–T4 回归 2 个：(a) 合规流 `patch`——拒绝后人工 H 保留、目标 == H、store 里 B 可恢复；(b) 流氓流 `apply_patch`——无视拒绝直接写 A 后 after 报未保护、无收据、store 里 B 可恢复；H 本身无法恢复已如实写进测试注释与 KNOWN_LIMITATIONS §2 | `fixes/FIX-R1-02-adapter-race-regression.md`；`reviews/FIX-R1_REVIEW.md` §6 |
| FIX-R1-P2 | 独立审查 P2-R1-01/02/06 补修 | `4f7beca` | P2-R1-01 卡内“修复前已失败（4 项）”→“3 项”附复现条件；P2-R1-02 新增 no-write-observed 回归 1 个（opencode 66/66、全量 379/379）；P2-R1-06 删 after-hook patch 分支 pending 读取死代码，拟议哈希一律从 patchText + 基线重推导；typecheck 0、verify:docs PASS | `03_tasks/TASK_INDEX.md` FIX-R1-P2 行；本包 §6 P2 表 |
| T014-FIX-R1 | R1 P0-01 修复重冻（FIX-R1 + P2 补修）并重新生成发布包 | （本任务；见 manifest.json） | 见 §7：全部验收命令 exit 0（重测） | `06_runtime_evidence/t014-fix-r1/` |

祖先链：冻结提交 `635fcee` 的祖先包含上述全部结果提交（T013-REVERIFY 已核
“祖先链无夹带”；FIX-R1 独立审查已核 `34fadf9..41e06b1` 仅 1 个提交、13 个文件、
无夹带，`41e06b1..4f7beca` 仅 P2 补修 6 个文件；见 §9 与随包 Git bundle）。

---

## 5. 冻结树与发布包内容

- **冻结提交：** `635fcee34c96d3d257e93bb27d488d3d0f65f426`（完整 SHA，见 manifest.json）。
- **发布 ZIP：** `dist/patchrace-1.0.0.zip`（哈希与字节数见 manifest.json 的 `zip` 字段；
  `verify:handoff` 独立重算核对，不只信生成脚本输出）。
- **ZIP 内容：** 源码 `src/` + 适配器插件（`.opencode/plugins/patchrace/`、
  `src/adapters/`、`examples/claude-code-settings.json`）+ 文档
  （`README.md`、`SECURITY.md`、`KNOWN_LIMITATIONS.md`、`THIRD_PARTY_NOTICES.md`、
  `LICENSE`、`docs/`）+ `package.json` + `package-lock.json` + `tsconfig.json` +
  `scripts/`（构建与门禁脚本，含 `verify-handoff.mjs` 与 `build-release.mjs`）+
  `tests/` + `fixtures/`（测试与回归夹具）+ `native/linux/exchange.c`（Linux
  提交 helper 源码；二进制由 `ensureExchangeBinary` 在运行时用 `cc` 现场编译，
  不进包）+ 冻结规格 `01_spec/`（含新增的 FIX-R1 修正案
  `SPEC_AMENDMENT_A_OPENCODE_PATCH_REFUSAL.md`；`PROJECT_BOOK.md` 与
  `IMPLEMENTATION_PLAN.md` 一字未动）+ 任务索引 `03_tasks/TASK_INDEX.md` +
  T013 审查基线 `05_reviews/REVIEW_INDEX.md` + `reviews/T013_REVIEW.md` 与
  `reviews/FIX-R1_REVIEW.md` +
  8 份修复任务卡 `fixes/`（T013 的 6 份 + FIX-R1 的 2 份）+ 发布文件
  （`REVIEW_INDEX.md`、`REVIEW_PACK_01.md`、`REVIEW_PACK_02.md`）+
  `evidence/`（索引与关键 JSON，见下）。
- **ZIP 排除：** `node_modules/`、`dist/` 构建产物（接收方 `npm ci` + `npm run build`
  可重建）、`.git/`、`06_runtime_evidence/` 的 `work/` 复现目录等大体积过程证据。
- **ZIP 内 `evidence/` 收录（仅索引与关键 JSON）：**
  `evidence/EVIDENCE_INDEX.md`（全部关键证据的仓库内路径索引）、
  `evidence/t001-probe-result.json`（T001 能力探测 8/8）、
  `evidence/t010-repro-100.json`（冻结当日 repro:100 全量结果，100/100）。
  全部过程证据仍在 git 的 `06_runtime_evidence/` 中（约 96 MB，约 2.3 万个文件），
  不必进 ZIP；manifest.json 的 `evidence` 字段列出仓库内路径。
- **归档说明修正（R1 P2-06 / FIX-R1-06，本节取代 REVIEW_PACK_01 §5 的错误说法）：**
  REVIEW_PACK_01 §5 曾称 ZIP 包含 `manifest.json` 与 `SHA256SUMS`，与实际不符——
  **ZIP 内不含 `manifest.json` 与 `SHA256SUMS`**：它俩各自记录 ZIP 自身的哈希，
  无法自引用，故只能存在于 Drive `07_release/` 文件夹的独立归档位置（与 ZIP 同级），
  ZIP 内只收 `REVIEW_INDEX.md`、`REVIEW_PACK_01.md`、`REVIEW_PACK_02.md` 三份发布文件。
  `SHA256SUMS` 覆盖 ZIP 全部 223 个成员（含 `REVIEW_INDEX.md` 与两份 REVIEW_PACK，
  不含 `manifest.json` 与 `SHA256SUMS` 自身）；文件内每行格式为
  `<sha256>  <包内相对路径>`。校验仍按 §1：解包后在包内目录执行
  `sha256sum -c <仓库绝对路径>/07_release/SHA256SUMS`，223 行全部 OK。
- **Drive 归档说明：** Drive `07_release/` 文件夹内，上一轮（R1）的四份旧文件已保留为
  历史（改名 `SUPERSEDED-r1-` 前缀，不删除：`SUPERSEDED-r1-manifest.json`、
  `SUPERSEDED-r1-SHA256SUMS`、`SUPERSEDED-r1-REVIEW_INDEX.md`、
  `SUPERSEDED-r1-patchrace-1.0.0.zip`）；`REVIEW_PACK_01.md` 与 `EVIDENCE_INDEX.md`
  的 Drive 独立副本保持原样未改名（R1 历史记录）。注意：Drive 独立副本里的
  `EVIDENCE_INDEX.md` 仍为 T014-FIX02 版——新版以 ZIP 内 `evidence/EVIDENCE_INDEX.md`
  与仓库 `07_release/EVIDENCE_INDEX.md` 为准（新 repro 运行路径与 FIX-R1 行均已同步）。
  新版 `manifest.json`、`REVIEW_INDEX.md`、`SHA256SUMS`、`patchrace-1.0.0.zip`、
  `patchrace-1.0.0-fix-r1.bundle`、`REVIEW_PACK_02.md` 均已上传至同一文件夹；
  九份 T014-FIX-R1 验收日志另在 P037 根目录以 `05_evidence__fix-r1-logs__` 前缀平铺归档。
- **Git bundle：** `patchrace-1.0.0-fix-r1.bundle`（随本包同在 Drive `07_release/` 文件夹），
  供终审独立验证祖先链：`git bundle verify` 须 OK，bundle 的 head 指向新冻结后的
  main HEAD（打包后核验提交，祖先链含冻结提交 `635fcee`）。

---

## 6. R1 裁决与修复对照（本轮 R2 的审查重点）

R1 裁决：**FINAL_VERDICT: FAIL**（2026-12-03 01:19 GMT 发送，GPT-6.2 Extra High，
P037 建立对话第 1/5 轮，思考 11 分 19 秒；裁决全文见 Drive reviews 文件夹
`P037_FINAL_REVIEW_R1_VERDICT.md`，ID `1lVpt-ysVuK84N0wT7lZ5oblkHzQ-4qCZ`）。
R1 审查对象为冻结提交 `7faeb28` 的发布包（ZIP 621,979 B、SHA `6a1b3c1c…be1b4`、218 文件）；
本包的审查对象是修复后的新冻结 `635fcee`。R1 的 P0/P1/P2 逐项处置如下。

### P0（1/1 已消除）

| 编号 | 缺陷 | 消除方式（FIX-R1-01/02，提交 `41e06b1`；独立审查 `reviews/FIX-R1_REVIEW.md` §3/§6） |
|---|---|---|
| P0-01 | OpenCode `patch`/`apply_patch` 直接写入竞态：before-hook 检查通过后允许直接写目标文件、无重定向，after-hook 却返回 `protected: true` 与 `TOOL_APPLIED_VERIFIED`；人工版 H 可静默丢失（原 P2-10 升级） | before-hook：分派进 patch 分支后、做任何解析/暂存/检查之前即抛 `OpenCodeHookRefusal`（coverage `patch-direct-refused`），`patch` 与 `apply_patch` 共用同一分支，目标零触碰、不写 pending。after-hook：目标 == 拟议时报 `patch-direct-unprotected`、`protected: false`、无收据（pending 与重推导两条路原汇同一分支；FIX-R1-P2 进一步删去不可达的 pending 读取，拟议哈希一律从事件 patchText + 基线重推导）。死代码清理：`applied-verified` / `patch-staged` / `residualWindow` 从源码与测试删净，全仓 grep 在 `src/`、`scripts/`、`tests/`、`.opencode/` 内零命中；`TOOL_APPLIED_VERIFIED` 仅余 v1.0.0 历史叙述句；pending 的 `redirectKind` 只剩 `"staging-path"`。T0–T4 回归 2 个（合规流 H 保留、流氓流上报未保护无收据、B 可恢复）+ no-write-observed 回归 1 个（FIX-R1-P2）。`write`/`edit` 重定向 + 提交路径零逻辑改动；Claude 适配器未动。独立审查结论：P0 0 项，可进重新冻结 |

### P1（1/1 已关闭）

| 编号 | 缺陷 | 处置（FIX-R1-05，重冻核销） |
|---|---|---|
| P1-01 | 最终发布测试证据不完整：九份 T014-FIX02 原始日志 GPT 未取得正文 | 九份 T014-FIX02 原始日志 + SUMMARY.json 已归档到 Drive P037 根目录（`05_evidence__t014-fix02-logs__` 前缀），MD5 已核对；T010 独立 Oracle 结果同步归档。见下表。另：本轮 T014-FIX-R1 的九份新验收日志亦已归档（`05_evidence__fix-r1-logs__` 前缀，见 §7 末尾）。注意：这 100 组竞态实验覆盖的是 T006 原子提交提供器，不能替代 OpenCode 直接写入路径的验证——后者现由 T0–T4 回归 + no-write-observed 回归覆盖（见 P0-01 行）。 |

**P1-01 证据位置（Drive P037 根目录，`05_evidence__t014-fix02-logs__` 前缀）：**

| 文件 | Drive ID |
|---|---|
| `05_evidence__t014-fix02-logs__01-npm-ci.log` | `13XVtg4Jivw9HPF21qT3Rc6x4WBKX1x14` |
| `05_evidence__t014-fix02-logs__02-typecheck.log` | `1EQ3Fxk3zyNqMyNH3NGYYQoOVphFteUMA` |
| `05_evidence__t014-fix02-logs__03-test.log` | `1aU7Mb2It0pWIo91F3Ycc2PjYZqggoSX_` |
| `05_evidence__t014-fix02-logs__04-repro-100.log` | `1CDf4d95G7ELyIeswBibL8QdLoWhO1JUn` |
| `05_evidence__t014-fix02-logs__05-test-race.log` | `1Ak6hHoKBO-O7Ss1t5v1GFwroPringvGm` |
| `05_evidence__t014-fix02-logs__06-verify-docs.log` | `1cgXkC4gg7Wv-NF-yPZfwopHEbc0xFJR_` |
| `05_evidence__t014-fix02-logs__07-build.log` | `1xy_iWl2KEW5e_Kj6BiziNqkABRz_JCm8` |
| `05_evidence__t014-fix02-logs__08-verify-release.log` | `1lB9VS2BttYK1aEk_cuAxPFVqLjbe5_J5` |
| `05_evidence__t014-fix02-logs__09-verify-handoff.log` | `1ePUozWNNDvccD1W2MG8dE4XOH9Y-Powi` |
| `05_evidence__t014-fix02-logs__SUMMARY.json` | `1tTYXPWJclzlqHwYPpKIt-yPJssNSWG4r` |

**T010 独立 Oracle 结果（Drive P037 根目录，`05_evidence__t010-oracle__` 前缀）：**

| 文件 | Drive ID |
|---|---|
| `05_evidence__t010-oracle__t010-repro-100.json` | `19U_tOh_xXFn5Kw3hhLqyjRyciJ5BDnAF` |
| `05_evidence__t010-oracle__t010-repro-100.log` | `12sdThYgCAk-7CvJVO2RxeRwDe6TeM_J9` |

### P2（R1 的 17 项 + 独立审查的 6 项）

R1 §4 的 P2 项状态（本轮核销后）：

| 编号 | 内容 | 状态 |
|---|---|---|
| P2-01 | 上下文行后的 `\ No newline` 标记拒绝 | 接受为已知限制（KNOWN_LIMITATIONS §5） |
| P2-02 | CRLF 基线与 LF 补丁不兼容 | 接受为已知限制（KNOWN_LIMITATIONS §4） |
| P2-03 | 误拒 `..foo` 文件名 | 已修复（T013-FIX04 / `088b443`） |
| P2-04 | KNOWN_LIMITATIONS 文档过期 | 已修复（T013-FIX05 / `7e946e9`） |
| P2-05 | readSnapshot 不验证记录字段 | 已修复（T013-FIX06 / `296f536`） |
| P2-06 | 状态机转移表不参与运行时查表 | 接受的设计限制 |
| P2-07 | lineEnding 只记录不消费 | 接受的限制 |
| P2-08 | OpenCode after-hook 使用唯一 pending 回退 | 接受的限制 |
| P2-09 | 崩溃可能遗留临时文件 | 接受的限制 |
| P2-10 | OpenCode patch 直接写入的残留竞态 | **已关闭，不再是已知限制**——R1 升级为 P0-01，本轮 FIX-R1-01/02 已消除（见 P0-01 行）；KNOWN_LIMITATIONS §2 标题改为 “FIXED in FIX-R1” |
| P2-11 | 未在真实 OpenCode 服务器运行 | **仍未解决，非阻断，但必须披露**——见下文“诚实声明的两处局限”之二 |
| P2-12 | 新增 snapshot.json | 接受的设计差异 |
| P2-13 | 不支持简写 `@@` | 接受的限制 |
| P2-14 | 相邻行修改被识别为冲突 | 接受的 Git 合并语义 |
| P2-15 | T006 关于 fs.writeFile 的交接表述不准确 | 已核实关闭 |
| P2-16 | P2-01 的重复记录 | 同 P2-01 |
| P2-17 | APPLIED 数量受并发时序影响 | 接受的设计限制 |

FIX-R1 独立审查的 P2 项（`reviews/FIX-R1_REVIEW.md` §4）：

| 编号 | 内容 | 处置 |
|---|---|---|
| P2-R1-01 | FIX-R1-01 任务卡称“`verify:handoff` 在修复前已失败（4 项）”，与干净 worktree 复现（3 项）不符 | 已修复（FIX-R1-P2 / `4f7beca`）：卡内改为 3 项，附复现条件（补齐冻结 ZIP 原物 621,979 B 与缺失证据文件后 3 项：TASK_INDEX size、TASK_INDEX SHA-256、`files modified` 一项；裸 worktree 7 项含 4 项缺文件 artifact）；TASK_INDEX 行内“其中 2 项”→“其中 3 项” |
| P2-R1-02 | patch 分支 `no-write-observed`（目标仍 == base → `protected: true`）无回归测试 | 已修复（FIX-R1-P2 / `4f7beca`）：补 1 个回归测试（before 拒绝 → 不写目标 → after 报 `no-write-observed`、`protected: true`、无收据）；opencode 66/66、全量 379/379 |
| P2-R1-03 | 流氓工具的 H 丢失仍不可恢复——保证范围是“合规工具” | 接受为已披露的架构残留，不派产品任务；见下文“诚实声明的两处局限”之一 |
| P2-R1-04 | P2-11（未在真实 OpenCode 服务器运行）仍未解决 | 接受为已知限制，非阻断；见下文之二 |
| P2-R1-05 | R1 返工项 05（九份日志归档）、06（归档说明修正）、07（四份 HTML 报告）不在 FIX-R1 分支内 | **重冻核销（本包）：05 ✓（上表九份日志 + T010 Oracle 的 Drive 位置）；06 ✓（本包 §5 归档说明修正）；07 ✓（下表四份 HTML 报告 + EVIDENCE.md 的 Drive 位置）** |
| P2-R1-06 | after-hook patch 分支读 `pending?.proposedSha256` 的那条路实际不可达（死代码） | 已清理（FIX-R1-P2 / `4f7beca`，可选项已做）：删去 pending 读取，拟议哈希一律从 patchText + 基线重推导；改动干净，typecheck 0、全量 379/379；修正案与 FIX-R1-01 卡的两路汇合表述同步更新 |

**R1 返工项 07 核销——四份 T011 HTML 演示报告（Drive P037 根目录，`05_evidence__t011-report__` 前缀）：**

| 文件 | Drive ID |
|---|---|
| `05_evidence__t011-report__report-e2e-conflict.html` | `1lWdvC3jtde4zE6SUy-yRmN3X8tu5h_ox` |
| `05_evidence__t011-report__report-injection.html` | `14MwQTQ4rtIEfVBnb9TjQNOTgMvZJDOoV` |
| `05_evidence__t011-report__report-r021-conflict.html` | `1wlAXzTXQa4cjLawVBFXQ9igGnhDeS9mk` |
| `05_evidence__t011-report__report-ready.html` | `1omL16ekOfXd3SJI03NECZboFCvmdXteA` |
| `05_evidence__t011-report__EVIDENCE.md` | `17chq6-uSUS9_Ojn-3LVX213TySoIEcLv` |

### 诚实声明的两处局限（R2 材料不得粉饰）

1. **流氓工具的 H 丢失仍不可恢复（P2-R1-03）。** 本包保证的范围是**合规工具**：服从 before-hook 拒绝的工具什么都写不了，H 保留于目标文件（新回归 (a) 已断言）。一个无视拒绝、直接写 A 的流氓工具会覆盖 H，且 H **无法恢复**——store 只有基线 B，从无 H（新回归 (b) 如实断言目标 == A，并以注释写明 H 不可恢复）。hook 架构内无解（hook 无法强制阻止一个无视它的工具写盘；文件系统级强制超出 v1.0 范围）。本包任何地方均不把流氓流写成“H 可恢复”；R2 检查点 (3) 的回答是：合规流 H 在目标文件中可找回，流氓流 H 不可恢复、但丢失会被上报、永不发收据。
2. **P2-11 未在真实 OpenCode 服务器运行，仍未解决（非阻断）。** FIX-R1-04-LOG 诚实记为 PARTIAL：只做到 Node 级 hook 接线验证（66/66 测试覆盖）与入口静态形状断言；未执行 `opencode` 二进制、未加载 `@opencode/plugin`、未拉起真实服务器。是否在放行环境补跑，由总控在 R2 前决定；本包不写成“已在真实服务器验证”。Windows 仍 NOT_TESTED（`windows.ts` 恒返回 STAGED_ONLY，未假装通过）。

### R1 其余返工项对照

| R1 §6 返工项 | 处置 |
|---|---|
| FIX-R1-01（P0）消除直接写入竞态 | 通过（见 P0-01 行；独立审查 P0 0） |
| FIX-R1-02（P0）适配器竞态回归 | 通过（见 P0-01 行；T0–T4 回归 2 个 + no-write-observed 回归 1 个） |
| FIX-R1-03（P0）修正 protected 状态与收据 | 通过（同 P0-01 行；全仓 grep 零现行语义残留） |
| FIX-R1-04（P1）真实 OpenCode V2 插件验证 | PARTIAL，诚实（见局限之二；`06_runtime_evidence/fix-r1-plugin/FIX-R1-04-LOG.md`） |
| FIX-R1-05（P1）补齐发布门禁证据 | 通过（见 P1-01 行；九份日志 + T010 Oracle 已归档） |
| FIX-R1-06（P2）修正归档说明 | 通过（见 §5 归档说明修正） |
| FIX-R1-07（P2）补充 HTML 演示证据 | 通过（见 P2-R1-05 行；四份 HTML + EVIDENCE.md 已归档） |

---

## 7. 冻结当日实测数字（T014-FIX-R1 重冻，2026-12-03，全部 exit 0）

完整日志：`06_runtime_evidence/t014-fix-r1/`（每条命令独立日志 + 退出码文件；T014-FIX02 日志仍在 `06_runtime_evidence/t014-fix02/`，T014-FIX01 日志仍在 `06_runtime_evidence/t014-fix01/`，T014 原始日志仍在 `06_runtime_evidence/t014-freeze/`）。

| 验收命令 | 结果 | 证据日志 |
|---|---|---|
| `npm ci` | exit 0 | `01-npm-ci.log` |
| `npm run typecheck` | exit 0（`tsc --noEmit` 零错误） | `02-typecheck.log` |
| `npm test`（全量） | **379/379**，16 个文件，exit 0（冻结时 376/376，+3 为 FIX-R1-02 的 2 个 T0–T4 回归与 FIX-R1-P2 的 1 个 no-write-observed 回归） | `03-test.log` |
| `npm run repro:100` | **100/100**，LOST_HUMAN_CONTENT 0，冲突 25/25，正常应用 35/35；分类 clean 20/20、stale 20/20、non-overlap 15/15、overlap 15/15、exchange-window 15/15、concurrent 10/10、unsupported 5/5 | `04-repro-100.log`；`06_runtime_evidence/t010-race/run-2026-12-03T02-07-21-319Z/repro-100.json` |
| `npm run test:race` | **2/2**，exit 0 | `05-test-race.log` |
| `npm run verify:docs` | PASS（4 文档 + LICENSE，54 包，T010 100/100 LOST 0 冲突 25/25 应用 35/35，T001 probe 8/8） | `06-verify-docs.log` |
| `npm run build` | exit 0（`tsc` + launcher `dist/cli.js`） | `07-build.log` |
| `npm run verify:release` | PASS（依次 typecheck + 全量 379/379 + repro:100 100/100 + test:race 2/2 + verify:docs + build） | `08-verify-release.log`；其内部 repro 运行 `run-2026-12-03T02-08-53-958Z/repro-100.json` |
| `npm run verify:handoff` | PASS（11/11 检查全绿：6 份交付物、manifest 解析、223 文件工作树哈希、冻结提交零修改、ZIP 666,783 B 与 SHA 一致、ZIP 成员集 223、成员内容哈希全过、SHA256SUMS 223、REVIEW_INDEX 222 行、零占位标记、门禁数字 379/379） | `09-verify-handoff.log` |
| 解包 `sha256sum -c` | **223/223 OK**（解包副本上重算，exit 0） | `12-extract-sha256sum.log` |
| 解包冒烟（npm ci + build + 全量测试 + CLI read） | exit 0：npm ci 0、build 0、`--version` 打印 `patchrace 1.0.0`、`--help` 0、解包内全量测试 **379/379**、CLI read 合成文件 exit 0（快照 JSON 正常） | `13-extract-npm-ci.log`、`14-extract-build.log`、`15-extract-version.log`、`16-extract-help.log`、`17-extract-test.log`、`18-extract-cli-read.log` |
| 独立重算（Python，不经构建脚本） | PASS：manifest 223 文件对工作树、ZIP 尺寸与 SHA、SHA256SUMS 223、REVIEW_INDEX 222 行、ZIP 成员 223，全部一致 | `11-independent-check.log` |

环境：Node v24.22.1、npm 10.9.4、git 2.43.0、Linux（VM）。`repro:100` 每次重跑
重写 `fixtures/schedules/INDEX.json` 的 `generatedAt` 时间戳（内容不变，已知行为，
见 KNOWN_LIMITATIONS §8）；每次跑后均已 `git checkout` 恢复为提交态，冻结树干净。
新冻结的九份验收日志（01–09）已归档到 Drive P037 根目录（`05_evidence__fix-r1-logs__`
前缀平铺；日志文件名与本地 `06_runtime_evidence/t014-fix-r1/` 内一致，另含 SUMMARY.json）。

---

## 8. 复现命令清单（接收方 / 终审复核用）

```bash
git rev-parse HEAD                       # 应为冻结提交（或其后仅含 T014-FIX-R1 发布文件的提交）
npm ci                                   # 零运行时依赖；仅安装 54 个开发包（见 THIRD_PARTY_NOTICES.md）
npm run typecheck                        # 0 错误
npm test                                 # 379/379
npm run repro:100                        # 100/100，LOST 0（约 30 秒；产生新 run 目录）
npm run test:race                        # 2/2
npm run verify:docs                      # PASS
npm run build                            # 生成 dist/cli.js
node dist/cli.js --version               # patchrace 1.0.0
node dist/cli.js --help                  # exit 0
npm run verify:release                   # PASS（全套门禁）
npm run verify:handoff                  # PASS（发布交接门禁）

# 最小端到端冒烟（合成文件，不碰真实代码）：
mkdir -p /tmp/pr-smoke && cd /tmp/pr-smoke && git init -q .
printf 'export function total(items: number[]) {\n  return items.reduce((sum, item) => sum + item, 0);\n}\n' > total.ts
node <repo>/dist/cli.js read total.ts --json
# 按 CLI 输出的快照 ID 准备/检查/应用补丁；完整流程见 README.md 与项目书 §4.4
```

---

## 9. 已知限制全文索引

全文见 `KNOWN_LIMITATIONS.md`（冻结树内，ZIP 内亦有）。以下为条目索引，
含 T013 接受的 P2 项与 FIX-R1 的新披露；终审须知悉，任何一项都不构成发布阻断（P0/P1 已清零）：

- §1 范围：单文件、UTF-8、5 MiB、diff 1 MiB；不拦截任意 shell/MCP/编辑器写入。
- §2 适配器边界：OpenCode `patch`/`apply_patch` 直接写入一律拒绝（FIX-R1；原残留窗口已关闭，标题 “FIXED in FIX-R1”）；流氓工具无视拒绝直接写时人工版本 H 不可恢复（P2-R1-03，已披露；保证范围是合规工具）；after-hook 唯一 pending 回落（P2-08）；T009 未在真实 OpenCode 服务器实跑（P2-11）。
- §3 平台：Linux renameat2 已实测；**Windows NOT_TESTED**（ReplaceFileW 只审了
  门禁代码，未实跑；`windows.ts` 恒返回 STAGED_ONLY）。
- §4 行尾：CRLF 基线 + LF 补丁无法应用（P2-02，git 自身行为）；`lineEnding`
  只记录不消费（P2-07）。
- §5 diff 语义：简写 `@@` 被拒（P2-13）；相邻行编辑是冲突（P2-14）；上下文行后
  `\ No newline` 标记被拒（P2-01/P2-16）；`snapshot.json` 为 §3.3 列表外新增文件（P2-12）。
- §6 并发：S7/T010 APPLIED 数时序相关（P2-17），验收口径为“0 丢失 + 终态合法”。
- §7 报告：见证行号为合并输出行号（非逐文件行号，报告内明文）；CRLF 内容行保留 `\r`。
- §8 过程证据：`INDEX.json` 的 `generatedAt` 每次重跑被重写（P2-11）；能力探测
  tmp 目录与 store 临时文件崩溃时可能残留（P2-09）；`src/commit/` 两处 `writeFile`
  均为合规暂存/探测写（P2-15）。
- §9 历史缺陷：npm-link 静默缺陷已由 T012-FIX01（`69ff2ff`）修复并复现核过（P2-04 已更新）。
- §10 覆盖范围：已同步 FIX-R1 口径——直接 OpenCode `patch` 写由无视 before-hook 拒绝的工具执行时，报未保护、永不发收据，但被覆盖的人工版本不可恢复（见 §6 局限之一）。

---

## 10. 冻结说明、版本注记与回退

- **冻结范围：** 本任务只做 R1 P0-01 修复后的重新冻结、打包、哈希、证据。生产源码改动
  仅限 `src/adapters/opencode-v2.ts` 的 patch 路径（FIX-R1-01/02）与 FIX-R1-P2 的死代码
  清理；测试改动仅限 `tests/unit/adapters/opencode.test.ts`（patch 测试重写 + 3 个新回归）；
  文档同步 7 处（修正案新增、KNOWN_LIMITATIONS / README / SECURITY / 插件 README 与
  index.ts / verify-docs 锚点）；冻结基础设施更新 2 处（`scripts/build-release.mjs` 的
  证据目录与任务行、`scripts/verify-handoff.mjs` 的 379 门禁）；其余生产源码、CLI、
  T006 提交提供器、Claude Code 适配器零改动。
- **冻结规格不动：** `01_spec/PROJECT_BOOK.md` 与 `01_spec/IMPLEMENTATION_PLAN.md` 一字未动；
  T009 原文允许 patch 不重定向，本次行为与之偏离——偏离已记录在新增修正案
  `01_spec/SPEC_AMENDMENT_A_OPENCODE_PATCH_REFUSAL.md`（偏离条款、原因、新行为、影响范围），
  KNOWN_LIMITATIONS §2 与本包 §6 引用它。
- **版本注记：** 发布包仍为 `patchrace-1.0.0`，manifest `version` 为 `1.0.0`；
  `package.json` / README / `--version` 三者一致，`node dist/cli.js --version` 打印
  `patchrace 1.0.0`。唯一保留的 `0.1.0` 是 `KNOWN_LIMITATIONS.md` §9 的两处历史叙述
  （T012-FIX01 当时打印的版本，历史事实，不改写）。
- **验收说明：** 8 条验收命令在冻结内容树上实测全部 exit 0（见 §7；验收运行时工作树与
  冻结提交 `635fcee` 仅差 `07_release/EVIDENCE_INDEX.md` 一处文档同步——新 repro 运行路径
  在验收后填入，该文件不被任何门禁执行；详见 `06_runtime_evidence/t014-fix-r1/SUMMARY.json`
  的 deviations）。`verify:handoff` 在打包后重跑（09 日志），解包 `sha256sum -c` 与
  解包冒烟（npm ci + build + 全量测试 + CLI read）在解包副本上重跑（12–18 日志）。
- **截图说明：** 本机无任何无头浏览器，未安装浏览器、未绘制 mock 图，不伪造截图。
  证据即 HTML 报告文件本身（T011 的 4 份报告在 `06_runtime_evidence/t011-report/`，
  离线任意浏览器打开即看；窄屏为同一响应式文档）。本包的复核不依赖截图。
- **回退：** 失败回退提交 = `34fadf9`（T014-FIX02 核验提交，R1 修复前的最后已核验状态）。
  本次冻结全部验收通过，无回退。任何后续改动都须另开任务，不得直接改冻结树。
- **发布状态：** 只有在独立终审 `FINAL_VERDICT: PASS` 后才能标记为完成
  （项目书 §14）。本包为终审材料，不代表已发布。R1 裁决为 FAIL（P0-01），本轮 R2
  仍在同一 P037 建立对话继续（第 2/5 轮），不需要另开终审续审对话。
