# P037 PatchRace（补丁竞态盾）项目书

**PROJECT_ID:** P037  
**SLUG:** `patchrace`  
**SPEC_VERSION:** 1.0.0  
**立项日期:** 2026-11-29  
**立项裁决:** `GO`（去重已裁决；技术实施受 S0 原子提交能力门槛约束）  
**规格状态:** `SPEC_FROZEN / NOT_IMPLEMENTED`  
**许可证:** MIT  
**现金预算:** £0 / $0  
**计划工期:** 单人 10 个工作日，约 76 小时  
**运行依赖:** Node.js 24.x、Git CLI；不依赖 LLM、GPU、收费 API、云服务或外部数据集  
**正式归档建议:** `agent project auto/P037-patchrace/`  
**项目 Owner 代理:** Muse（调度、门禁、取证、归档；不编写业务代码）  
**配套文件:** `IMPLEMENTATION_PLAN.md` 1.0.0

> 本书定义待实现产品和算法契约。任何示例、测试数字和性能目标均为验收门槛，不代表软件已经实现、运行或通过测试。正式发布必须经过本立项对话的独立终审 `FINAL_VERDICT: PASS`。

---

## 0. 一页摘要

### 0.1 一句话价值

AI Coding Agent 依据旧文件生成补丁时，PatchRace 在写入前证明补丁对应的文件版本是否仍然有效；如果文件已被用户、IDE 或另一个代理修改，就拒绝盲目覆盖，给出三方冲突见证，并保留可恢复的各方版本。

### 0.2 产品定位

PatchRace 是一个**本地优先、跨 AI 编程工具的补丁写入一致性保护器**。它不是 IDE、代码生成器、Git GUI 或通用合并工具。它把“代理读到的版本”变成补丁应用的明确前置条件，并把最终文件提交变成可审查、可恢复的事务。

### 0.3 正式产品范围

v1.0 仅支持：
- 单个 UTF-8 文本文件的一次补丁事务；
- 由 `patchrace read` 或受支持的适配器捕获的不可变基础快照；
- Git unified diff；
- SHA-256 基线核验；
- Git `apply` / `merge-file` 作为补丁应用和三方合并内核；
- 单文件原子替换/交换、被替换版本留存和提交后核验；
- Claude Code 与 OpenCode V2 两个明确适配器；
- 本地 CLI、JSON 结果和静态 HTML 冲突见证报告。

v1.0 不声称拦截任意 shell 命令、所有 MCP 插件、任意编辑器扩展或任意文件系统写入。适配器未覆盖的写入通道必须被使用者关闭、限制，或明确标为不受保护。

---

## 1. 背景与真实痛点

### 1.1 目标用户

第一受众：
- 同时使用 Claude Code、OpenCode 等 AI Coding Agent 与 VS Code 等 IDE 的独立开发者；
- 在同一个工作目录内交替编辑、审批和运行多个 AI 编程代理的小团队；
- 需要保护未提交人工修改的工程师。

典型工作方式：
1. AI 代理读取 `src/auth.ts`；
2. 代理基于读到的内容生成补丁；
3. 用户在审批等待期间，使用 VS Code 修改同一个文件；
4. 代理继续执行旧补丁；
5. 如果写入工具没有正确的新鲜度检查，用户刚写的内容可能被覆盖，或代理基于过时上下文写出错误结果。

构思阶段的频率估计为多代理/人机并行用户每周约 1–2 次潜在冲突。这是规划假设，不是经过真人研究的发生率。一次恢复和重建人工修改估计需要 10–30 分钟；严重时会损失尚未提交的人工修改。这些时间同样是规划假设。

### 1.2 真实公开故障依据

| 来源 | 已核实内容 | 证据边界 |
|---|---|---|
| Claude Code #94794 | Read 后发生外部修改，再调用 Edit 时，工具可能成功执行却没有相应的“文件自上次读取后已修改”通知；问题描述还指出 Read 未重新启用 freshness tracking | 当前 Issue 正文主要证明通知/跟踪缺口，不单独证明每次都会丢失文件 |
| OpenCode #31776 | V1 `apply_patch` 在读取和计算补丁后、实际写入前存在等待窗口；外部进程修改文件时，旧内容可能被静默覆盖 | Issue 记录的是 V1 工具链问题，不代表所有当前版本仍有相同缺陷 |
| OpenCode #31248 | 对 edit、write、apply_patch、shell 等多个写入通道列出防护缺口；Issue 讨论了 V1 与 V2 的部分差异 | 不能把 Issue 中所有建议视为当前版本已实现或未实现 |
| OpenCode 当前 `file-mutation.ts` | 当前 dev 源码注释说明 host-local 锁只序列化合作的 OpenCode 修改，外部写入仍可能竞争 | 这是当前 dev 源码快照，不等于所有已发布版本的行为 |
| Node.js 文件系统文档 | 文档明确提醒先 `access()` 再操作会引入竞态；普通 `rename` 可覆盖目标文件 | 普通 Node 文件 API 本身不提供“仅当目标内容仍等于指定 SHA-256 时才替换”的跨进程条件提交 |
| Git 官方文档 | `git apply --3way` 和 `git merge-file` 提供补丁与三方合并能力 | 合并算法不等同于独立的写入事务、跨工具拦截或最终提交保护 |

原始网址：
- https://github.com/anthropics/claude-code/issues/94794
- https://github.com/anomalyco/opencode/issues/31776
- https://github.com/anomalyco/opencode/issues/31248
- https://github.com/anomalyco/opencode/blob/dev/packages/core/src/file-mutation.ts
- https://github.com/anomalyco/opencode/blob/dev/packages/core/src/tool/apply-patch.ts
- https://nodejs.org/api/fs.html
- https://git-scm.com/docs/git-apply
- https://git-scm.com/docs/git-merge-file

### 1.3 当前 workaround 及其不足

| Workaround | 有效之处 | 未覆盖的问题 |
|---|---|---|
| 频繁 Git commit | 保存已提交版本，便于回滚 | 未提交人工修改仍在工作树；提交本身不能自动拦截代理旧补丁 |
| Git worktree | 隔离不同分支/代理的工作目录 | 需要用户预先组织工作区；未提交修改的跨工作树协调仍需明确流程 |
| 要求代理重新读取 | 可更新模型上下文 | 依赖代理遵守提示；重新读取与最终写入之间仍有窗口 |
| IDE 文件变更通知 | 帮助用户观察变化 | 通知不是提交时的强制条件；代理可能忽略或错过通知 |
| `git apply --3way` | 可尝试合并两个基于同一基础版本的修改 | 不自动构成跨工具的写入前置条件；缺少原始 blob 时能力受限 |

**痛点不是“没有 diff 工具”，而是“补丁的基础版本没有被强制绑定到最终写入”。**

---

## 2. 去重裁决与差异化

### 2.1 正式裁决

`GO`。P037 与 P012 Edit Pact、Turnkeep 共享“不要静默丢失用户内容”的安全原则，但具体对象、状态模型、触发窗口和核心机制均有实质差异。

### 2.2 与 P012 Edit Pact 的边界

| 维度 | P012 Edit Pact | P037 PatchRace |
|---|---|---|
| 对象 | 人与 AI 协作修改的短文 | 代码仓库中的真实文件 |
| 主要问题 | AI 是否有权修改某段文字、哪些内容必须保护 | 代理基于旧版本生成的补丁能否安全提交 |
| 核心机制 | 修改授权、整段字面保护、逐项采纳、从原稿合成成稿 | SHA-256 基线、过期拒绝、三方冲突分析、条件提交 |
| 决策点 | 用户授权和内容采纳 | 文件版本与补丁版本是否仍一致 |
| 结果 | 批准后的文稿 | 安全提交、拒绝提交或冲突见证 |

### 2.3 与 Turnkeep 的边界

Turnkeep 的对象是 SQLite 中多智能体共享的工作记忆记录，核心机制包括 CAS、父依赖、污染传播、快照和原子完成。PatchRace 的对象是文件系统中的代码文件，定义性特征是代理读取文件到最终补丁写入之间的竞态窗口。

PatchRace 不实现共享工作记忆、任务依赖图、SQLite 状态账本或多智能体记忆恢复。

### 2.4 冻结的去重限制

禁止：
- 实现 P012 的逐段文字授权、短文改稿和原稿合成；
- 实现 Turnkeep 的工作记忆、任务 CAS、父依赖或污染传播；
- 把产品做成 Git GUI、通用 diff viewer 或通用代码审查工具；
- 把单次 SHA-256 比较描述成对任意文件系统写入的绝对保护；
- 声称能拦截任意 Bash、PowerShell、MCP、自定义插件或未接入的文件写入工具。

---

## 3. 产品目标、非目标与安全承诺

### 3.1 目标

1. 每个受保护补丁都有不可变基础快照和 SHA-256。
2. 任何受支持的补丁应用都必须引用一个明确的基础快照。
3. 发现基础版本过期时，不允许直接应用原补丁。
4. 能够比较 `BASE`、`CURRENT`、`AGENT_PROPOSED` 三个版本。
5. 输出机器可读 JSON 与人类可读 HTML 冲突见证。
6. 提交事务必须保存被替换版本；无法证明安全时 fail closed。
7. 对受支持的 100 组确定性读写交错场景，实现 0 次不可恢复的人工内容丢失。
8. 产品运行不调用 LLM、不上传源码、不发送遥测。

### 3.2 非目标

- 多文件原子事务；
- 二进制文件、图片、压缩包、数据库文件；
- 文件重命名、删除、符号链接和硬链接写入；
- 任意 shell 副作用拦截；
- 自动解决语义冲突；
- 自动选择“用户版”或“代理版”；
- 自动提交 Git commit、push 或创建 Pull Request；
- 远程云同步、账号体系、团队 SaaS；
- 对网络文件系统、云盘同步目录、FUSE/虚拟文件系统作未验证的安全保证。

### 3.3 安全承诺的精确定义

PatchRace 的 v1.0 承诺限定为：
- 所有经过受支持适配器/CLI 的单文件补丁事务；
- 目标为通过能力探测的本地文件系统；
- 目标文件是普通、非符号链接、非硬链接的 UTF-8 文本文件；
- 适配器所覆盖的写入工具必须将写入路由到 PatchRace；
- 未支持的写入通道不能被宣传为受保护。

**“0 次人工修改被覆盖”在验收中定义为：操作后，任何已写入的人工版本内容都必须仍在目标文件或 PatchRace 恢复区中可找回；不得静默销毁。** 对正常 stale-base 拒绝，目标文件必须保持逐字节不变。对于提交窗口内发生的特殊竞态，若不能安全回滚，必须进入 `RECOVERY_REQUIRED`，保留所有版本并明确告警，不得报告成功。

PatchRace 不承诺保护未接入的 shell 命令或自定义 MCP 工具直接写入。

---

## 4. 用户流程与交互设计

### 4.1 正常无冲突流程

1. 用户/适配器通过 `patchrace read` 捕获文件快照。
2. 代理读取快照并生成单文件 unified diff。
3. 适配器将补丁交给 `patchrace prepare`。
4. PatchRace 在临时目录中验证补丁能否应用到基础快照。
5. 用户/代理请求应用。
6. PatchRace 再次核对当前版本，并进入受支持的条件提交提供器。
7. 提交后验证被置换文件哈希、目标文件哈希和恢复副本。
8. 返回 `APPLIED`，输出报告 ID 和哈希收据。

### 4.2 发现过期版本

如果 `SHA256(CURRENT) != SHA256(BASE)`：

- 立即拒绝直接应用；
- 不对原目标文件执行普通写入；
- 计算 `git merge-file -p --diff3 CURRENT BASE AGENT_PROPOSED`；
- 如果无冲突，输出 `STALE_BASE_CLEAN_REBASE`，只生成候选合并文件，不自动提交；
- 如果有冲突，输出 `STALE_BASE_CONFLICT` 和冲突区段；
- 用户检查后，必须显式接受合并候选，并以当前文件的新哈希建立新基础版本，再执行一次独立提交。

### 4.3 冲突见证界面

静态本地 HTML 报告包含：
- 顶部状态：`PATCH REJECTED — STALE BASE`；
- 文件路径、快照 ID、基础 SHA-256、当前 SHA-256、补丁 SHA-256；
- 三栏对照：基础版本、用户当前版本、代理拟议版本；
- 冲突区段编号、起止行号和上下文；
- 合并候选预览（若可生成）；
- 提交状态、回滚状态、恢复文件位置；
- 操作建议：重新读取、审阅候选、显式接受或放弃。

报告完全静态，无外部脚本、字体、网络请求或遥测。所有源代码片段先做 HTML 转义。

### 4.4 CLI 交互契约

```bash
# 读取并记录文件基础版本；输出快照 ID 和内容
patchrace read src/math.ts --json

# 用某快照准备统一 diff
patchrace prepare --snapshot <snapshot-id> --patch changes.diff

# 检查当前文件是否仍与基础版本一致
patchrace check <patch-id> --json

# 生成三方差异报告；不修改目标文件
patchrace inspect <patch-id> --html report.html

# 仅当基线仍有效时提交
patchrace apply <patch-id> --confirm --json

# 查看恢复材料
patchrace recovery list --patch <patch-id>

# 删除单条快照/报告；必须显式确认
patchrace delete <patch-id> --confirm
```

禁止提供 `--force`、`--ours`、`--theirs` 自动覆盖快捷方式。

---

## 5. 核心机制与算法

### 5.1 文件版本模型

每个快照至少保存：

```json
{
  "schema": "patchrace.snapshot/1",
  "snapshot_id": "pr_01...",
  "workspace_id": "sha256(realpath(workspace))",
  "relative_path": "src/math.ts",
  "base_sha256": "<64-hex>",
  "size_bytes": 842,
  "file_identity": {
    "device": "platform-specific",
    "inode_or_file_id": "platform-specific",
    "mtime_ns": "diagnostic-only",
    "ctime_ns": "diagnostic-only"
  },
  "encoding": "utf-8",
  "line_ending": "LF",
  "captured_at": "ISO-8601"
}
```

`SHA-256` 是内容版本的主要判据；mtime/ctime/inode 仅作为身份与 ABA 风险诊断信息，不能替代内容哈希。

### 5.2 补丁准备

输入：基础快照、单文件 unified diff。

步骤：
1. 解析并验证 diff header；
2. 拒绝绝对路径、`..` 路径穿越、NUL、多个目标文件、二进制 patch、rename/delete/mode-change；
3. 在临时工作区还原基础快照；
4. 使用 `git apply --check` 检查；
5. 使用 `git apply` 应用到临时副本；
6. 保存 `AGENT_PROPOSED` 内容及 SHA-256；
7. 任何失败都不触碰原目标文件。

不使用 `git apply --reject`，避免部分 hunk 写入。

### 5.3 三方合并

定义：
- \(B\)：基础版本；
- \(C\)：当前文件；
- \(A\)：代理补丁应用到基础版本后的拟议版本。

PatchRace 调用：

```bash
git merge-file -p --diff3 \
  -L CURRENT -L BASE -L AGENT \
  current.txt base.txt agent-proposed.txt
```

解释：
- 若只修改不同区段，Git 可产生无冲突候选；
- 若双方修改同一区段且内容不兼容，产生 conflict markers；
- 若基础信息、编码或补丁无法可靠解析，返回 `UNSUPPORTED`，不猜测；
- 即使合并干净，也只生成候选，不自动提交。用户必须显式接受，并重新建立当前版本快照。

### 5.4 条件提交与恢复

**禁止使用普通 `hash → fs.writeFile` 作为安全提交。**

提交提供器按当前 VM 实测平台实现：

- Linux：优先探测 `renameat2(RENAME_EXCHANGE)`；目标与同目录暂存文件原子交换，原目标被保留在暂存路径。
- Windows：使用 `ReplaceFileW` 并指定唯一备份路径；核验备份内容和 API 返回状态。
- 其他系统或不支持的文件系统：只允许 `STAGED_ONLY`，不进行 live apply。

事务步骤：
1. 在目标同一卷/文件系统创建完整暂存候选并 flush；
2. 记录当前路径身份和哈希；
3. 调用原子交换/替换提供器，并保留被置换文件；
4. 读取被置换版本并计算 SHA-256；
5. 若被置换版本等于 `BASE`，提交可进入成功核验；
6. 若被置换版本不等于 `BASE`，执行回滚；保留代理候选和被置换用户版本；
7. 若回滚失败，进入 `RECOVERY_REQUIRED`，保留所有现存文件，不清理、不重试覆盖；
8. 提交后再次检查目标和恢复文件哈希，生成收据。

能力探测必须在真实目标文件系统上完成；仅仅发现系统 API 存在，不等于证明文件系统支持。能力未知时 fail closed。

### 5.5 哈希与数据假设

- 哈希：SHA-256，使用 Node.js `node:crypto`；
- 文件读取按原始字节计算哈希；
- v1 接受 UTF-8 文本，最大 5 MiB；
- diff 最大 1 MiB；
- 单补丁只允许一个普通文件；
- 不支持二进制、符号链接、硬链接、多文件事务；
- 不以 mtime 单独判断是否变化；
- 本地文件系统之外不承诺条件提交安全性。

---

## 6. 系统架构与模块划分

```text
AI Tool Adapter / CLI
        |
        v
Request Validator
        |
        +--> Snapshot Store ----> SHA-256 / File Identity
        |
        +--> Patch Validator ---> git apply --check / apply (temp only)
        |
        +--> Merge Engine ------> git merge-file --diff3
        |
        +--> Commit Provider ---> Linux / Windows native helper
        |                           |
        |                           +--> Displaced Version Backup
        |                           +--> Post-commit Verification
        |
        +--> Evidence Builder --> JSON Receipt + Static HTML Witness
```

模块职责：

| 模块 | 责任 |
|---|---|
| `core/hash.ts` | 原始字节 SHA-256 |
| `core/path-policy.ts` | workspace 约束、路径规范化、symlink/hardlink 拒绝 |
| `core/snapshot.ts` | 捕获、读取、验证基础快照 |
| `core/patch.ts` | unified diff 解析、路径约束、临时应用 |
| `core/merge.ts` | 调用 `git merge-file` |
| `core/witness.ts` | 冲突块和行范围提取 |
| `core/commit/` | 条件提交、交换、回滚和恢复 |
| `storage/store.ts` | 本地快照、候选和收据存储 |
| `cli/` | 命令与退出码 |
| `adapters/claude-code.ts` | Claude Code 显式文件工具适配 |
| `adapters/opencode-v2.ts` | OpenCode V2 显式工具适配 |
| `report/html.ts` | 本地静态冲突报告 |

---

## 7. 数据结构与接口

### 7.1 核心记录

`PatchRecord`：

```ts
interface PatchRecord {
  schema: "patchrace.patch/1";
  patchId: string;
  snapshotId: string;
  relativePath: string;
  baseSha256: string;
  patchSha256: string;
  proposedSha256: string;
  status:
    | "PREPARED"
    | "READY"
    | "STALE_BASE"
    | "STALE_BASE_CLEAN_REBASE"
    | "STALE_BASE_CONFLICT"
    | "APPLIED"
    | "RECOVERY_REQUIRED"
    | "STAGED_ONLY"
    | "UNSUPPORTED";
  createdAt: string;
}
```

`ApplyReceipt`：

```ts
interface ApplyReceipt {
  schema: "patchrace.receipt/1";
  patchId: string;
  decision: string;
  baseSha256: string;
  observedSha256: string;
  appliedSha256?: string;
  displacedSha256?: string;
  targetUnchanged: boolean;
  recoverableVersions: string[];
  provider: string;
  createdAt: string;
}
```

### 7.2 退出码

| Exit code | 状态 | 含义 |
|---:|---|---|
| 0 | APPLIED | 提交成功并通过核验 |
| 10 | STALE_BASE | 基础版本已过期，目标未被直接覆盖 |
| 11 | CONFLICT | 三方冲突，等待人工审阅 |
| 12 | UNSUPPORTED | 文件/文件系统/补丁超出支持范围 |
| 13 | PATH_REJECTED | 路径越界或不安全 |
| 14 | RECOVERY_REQUIRED | 事务发生竞态，版本已保留但需要恢复 |
| 20 | INTERNAL_ERROR | 未分类内部错误 |

CLI 标准输出使用稳定 JSON schema；诊断信息写 stderr。退出码不得因 UI 格式改变。

---

## 8. 可复现合成样本

### 8.1 基础文件

```ts
export function total(items: number[]) {
  return items.reduce((sum, item) => sum + item, 0);
}
```

### 8.2 代理补丁

```diff
--- a/src/total.ts
+++ b/src/total.ts
@@
 export function total(items: number[]) {
-  return items.reduce((sum, item) => sum + item, 0);
+  return items.reduce((sum, item) => sum + Math.max(0, item), 0);
 }
```

### 8.3 人工并行修改

```ts
export function total(items: number[], includeNegative = true) {
  return items.reduce((sum, item) => sum + item, 0);
}
```

如果双方对同一行作出不兼容修改，PatchRace 应输出：
- `decision: STALE_BASE_CONFLICT`
- `target_unchanged: true`
- 用户修改范围与代理修改范围；
- 三方冲突区段；
- 不存在自动覆盖或自动选择某一方。

若人工修改仅在不同区段，允许生成 `STALE_BASE_CLEAN_REBASE` 候选，但仍需用户显式接受。

---

## 9. 最小验证实验与验收指标

### 9.1 合成实验

创建 100 组确定性读写交错场景，包含：
- 基础版本未变化；
- 用户在代理读取后修改文件；
- 用户在审批等待期间修改文件；
- 两方修改不重叠区段；
- 两方修改重叠区段；
- 外部写入发生在最终提交前；
- 外部写入发生在原子交换后、核验前；
- 同一路径两个代理同时提交；
- 文件删除、重建、路径替换；
- 文件系统能力不支持时的 stage-only 行为。

所有场景使用合成文件，不招募真人，不上传真实代码。

### 9.2 发布门槛

| 指标 | 门槛 | 判定 |
|---|---:|---|
| 不可恢复人工内容丢失 | **0 次 / 100 组** | 任意一次即 P0，禁止发布 |
| 标准 stale-base 拒绝 | 100% | 目标文件逐字节保持原样 |
| 支持范围内真实冲突识别 | ≥99% | 以独立 oracle 标注的冲突区段为分母 |
| 无冲突补丁正常提交率 | ≥99% | 仅统计能力支持且基线有效的样本 |
| 原子提交提供器能力探测 | 100% 目标环境通过 | 不通过则 live apply 禁用 |
| 恢复副本哈希完整性 | 100% | 每条提交收据可核对 |
| 隐私 | 0 外传 | 网络审计/源码检查 |
| CLI 完整流程 | 100% 核心路径 | capture → prepare → check → apply/拒绝 → receipt |

100 组是确定性回归套件，不应被包装成对所有真实文件系统或所有并发调度的统计保证。

### 9.3 独立 Oracle

独立测试 Agent 使用自己的固定样本和简单逐行编辑脚本生成真值，不复用生产合并函数。对每组测试，记录：
- base/current/proposed 原始字节；
- 预期冲突区间；
- 预期提交决策；
- 操作后目标文件哈希；
- 恢复区文件哈希；
- 是否存在无法恢复的人工内容。

---

## 10. UI 与报告设计

v1.0 不做复杂 Web 应用，使用本地静态 HTML 报告，以控制两周范围。

主报告布局：
1. 顶部决策条：`APPLIED` / `PATCH REJECTED — STALE BASE` / `CONFLICT` / `RECOVERY REQUIRED`；
2. 左侧文件与版本信息；
3. 中央三栏 diff；
4. 下方冲突区段列表；
5. 右侧恢复材料、提交收据和下一步动作。

颜色语义：
- 绿色：已通过的提交状态；
- 橙色：过期但可生成无冲突候选；
- 红色：冲突或恢复阻断；
- 灰色：未支持/只暂存。

报告只读，不提供浏览器内直接写回源文件的按钮。所有确认操作通过 CLI 明确执行。

---

## 11. 技术栈与版本策略

| 组件 | 选择 | 原因 |
|---|---|---|
| Runtime | Node.js 24.x | 本地 CLI、跨平台路径/进程管理 |
| 语言 | TypeScript 5.x | 接口明确、类型检查 |
| 哈希 | Node `crypto` SHA-256 | 内置、无外部服务 |
| 补丁 | Git CLI | 成熟 unified diff 与 apply |
| 三方合并 | `git merge-file` | 可复现的三方合并与冲突标记 |
| 提交提供器 | Linux `renameat2` / Windows `ReplaceFileW` | 保留被置换版本；必须实测能力 |
| 测试 | Vitest 或 Node 内置测试，T001 冻结 | 免费、可自动化 |
| 报告 | 静态 HTML/CSS | 无服务端、离线可看 |

精确版本在 T001 实测后锁定到 `package-lock.json`。运行时不得调用 LLM、GPU、收费 API、遥测或云存储。Git 是外部运行时依赖，不复制 Git 源码。

---

## 12. 隐私、安全与许可证

- 默认数据目录位于用户本地状态目录；不上传文件内容、diff、路径、哈希或报告。
- 不启用遥测、崩溃上报或远程字体/CDN。
- 报告可查看、复制、删除；支持按 patch ID 删除和按 workspace 清空。
- 快照和恢复材料可能包含源代码，必须设置仅当前用户可读写的目录权限。
- 禁止将快照、候选、报告和恢复副本写入 Git 跟踪区；使用本地状态目录，不改写项目 `.gitignore`。
- 路径检查必须防止 `../`、绝对路径、symlink escape 和 workspace 外写入。
- 读取外部文件只作为数据；不得执行 patch 中的命令或把外部内容当作指令。
- 项目自身代码采用 MIT。
- 仅依赖开源 Node 开发工具；发布前生成 `THIRD_PARTY_NOTICES.md` 并核验全部直接/间接依赖许可证。
- Git CLI 作为系统依赖，不将其二进制或源码打包进项目。

---

## 13. 风险与最大反对意见

### 13.1 最大反对意见：Git 已经能做三方合并，为什么还需要 PatchRace？

如果 PatchRace 只是把 `git merge-file` 包一层界面，没有足够独立价值。

PatchRace 的价值来自：
1. 为代理的补丁保存明确的读版本基线；
2. 在多个 AI 工具的显式文件写入入口强制执行版本前置条件；
3. 对最终提交窗口进行原子替换/交换及被置换版本核验；
4. 在过期或冲突时拒绝盲目写入；
5. 为每次决策生成可复核的版本证据和恢复材料。

如果 T001/T006 无法证明目标环境的条件提交和恢复机制，项目必须停止 live apply，不得把普通 `hash-check + writeFile` 冒充无覆盖保证。

### 13.2 风险表

| 风险 | 级别 | 缓解 |
|---|---|---|
| 哈希检查与提交之间仍有竞态 | P0 | 原子交换/替换、被置换版本核验、回滚与备份 |
| 不受支持的文件系统 | P0 | 能力探测；失败则 `STAGED_ONLY` |
| Bash/PowerShell/MCP 绕过适配器 | P1 | 明确保护范围；严格配置中禁用未保护写入通道 |
| 多文件补丁部分提交 | P1 | v1 只接受单文件 |
| 三方合并误判 | P1 | 独立 oracle；冲突时 fail closed |
| Windows/Unix 路径差异 | P1 | 路径规范化与目标系统实测 |
| 报告包含私有源码 | P1 | 本地存储、权限限制、显式删除 |
| Git 未安装或版本不兼容 | P1 | T001 检测，不支持则不启动核心流程 |
| 小型 UI 视觉问题 | P2 | 以证据清晰、可读为主，不无限美化 |

---

## 14. 最终交付物

源码与发布包必须包含：
- `patchrace` CLI；
- `core/` 版本、补丁、合并、提交、恢复模块；
- Claude Code 适配器；
- OpenCode V2 适配器；
- Linux/Windows 目标平台中至少一个已实测的提交提供器；另一平台未实测时必须标注；
- 100 组确定性时序样本和独立 oracle；
- 自动化测试及真实日志；
- 静态 HTML 冲突报告；
- `README.md`、`LICENSE`、`THIRD_PARTY_NOTICES.md`；
- `SECURITY.md`、`KNOWN_LIMITATIONS.md`；
- `REVIEW_INDEX.md`、`REVIEW_PACK_XX.md`；
- 源码 ZIP、依赖锁文件、构建日志、运行截图、演示记录和 SHA-256 manifest。

发布状态只有在独立终审 `FINAL_VERDICT: PASS` 后才能标记为完成。

---

## 15. 外部参考资料与借鉴边界

| 资料 | URL | 借鉴 | 不复制/不声称 |
|---|---|---|---|
| Claude Code #94794 | https://github.com/anthropics/claude-code/issues/94794 | Read 与 freshness tracking 的真实缺口 | 不把通知缺失夸大为每次数据丢失 |
| OpenCode #31776 | https://github.com/anomalyco/opencode/issues/31776 | V1 apply_patch 的 stale write 竞态 | 不复制其工具代码 |
| OpenCode #31248 | https://github.com/anomalyco/opencode/issues/31248 | 多写入通道的保护边界 | 不声称 V2 已有完整跨进程保护 |
| OpenCode file-mutation.ts | https://github.com/anomalyco/opencode/blob/dev/packages/core/src/file-mutation.ts | 当前源码的 host-local lock 边界 | 不把合作进程锁称作 OS 级互斥 |
| Git apply | https://git-scm.com/docs/git-apply | unified diff 验证和应用 | 不把 `--3way` 当作提交 CAS |
| Git merge-file | https://git-scm.com/docs/git-merge-file | 三方合并和冲突标记 | 不复制 Git 实现 |
| Node.js fs | https://nodejs.org/api/fs.html | 文件 API 和竞态注意事项 | 不用普通 rename 伪装条件提交 |
| Linux rename(2) | https://man7.org/linux/man-pages/man2/rename.2.html | `RENAME_EXCHANGE` 等原子目录项操作 | 不推断所有文件系统均支持 |
| Windows ReplaceFileW | https://learn.microsoft.com/en-us/windows/desktop/api/winbase/nf-winbase-replacefilea | 替换文件并保留备份的系统 API | 必须实测失败语义，不推断任意文件系统保证 |
| Claude Code Hooks | https://claude.com/resources/articles/how-to-configure-hooks | PreToolUse/PostToolUse 接入点 | 不把 hook 说成文件系统级拦截 |
| OpenCode Plugins | https://opencode.ai/docs/build/plugins/server/ | 工具执行前后插件接入 | 不宣称拦截 shell 和任意自定义写入 |
| Kung & Robinson (1981) | https://doi.org/10.1145/319566.319567 | 乐观并发控制理论依据 | 不宣称本项目发明 OCC |

**立项结论：P037 GO。** 先实现单文件、可审计、可恢复的安全补丁事务；任何无法证明安全的场景一律拒绝 live apply。
