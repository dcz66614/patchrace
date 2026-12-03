# P037 PatchRace — 路径威胁模型

- **任务：** P037-T002（冻结）
- **规格依据：** `01_spec/IMPLEMENTATION_PLAN.md` §5 T002、§9（风险分级）；
  `01_spec/PROJECT_BOOK.md` §3.3（安全承诺的精确定义）、§5.2、§5.5、§12、§13.2
- **实现：** `src/core/path-policy.ts`；测试：`tests/unit/path-policy.test.ts`
- **环境锚点：** `evidence/T001_ENVIRONMENT.md`（Ubuntu 24.04.5、overlayfs 有效挂载、
  Node v24.22.1、Git 2.43.0）、`evidence/T001_COMMIT_PROVIDER.md`（T4b 发现）

> 本文档只描述**路径与文件身份**层面的威胁。补丁语义（hunk 校验）、三方合并
> 误判、提交窗口竞态分别由 T004、T005、T006/T010 覆盖，不在本文件里冒充已解决。
> 凡是写“已防御”的条目，必须能在 `tests/unit/path-policy.test.ts` 里找到
> 对应测试；凡是写“未覆盖”的条目，不得在任何文档或输出里暗示已被保护。

---

## 0. 信任边界

- **可信：** 本地工作区根路径由用户/调用方显式传入；Node `lstat`/`readFile`
  在调用瞬间返回的元数据；SHA-256 计算。
- **不可信：** 补丁文本里的全部路径（`diff --git`、`---`/`+++` 头）；任何
  由 agent、适配器或外部进程提供的文件名；目标文件在 check 与 commit
  之间被外部进程改动的内容（那是 T006 提交窗口的责任，不是路径策略的）。
- **假设（须由调用方保证，不由本模块证明）：**
  - `workspaceRoot` 本身是用户意图的工作区，且调用方传入的是解析后的绝对路径。
  - 检查与使用之间存在 TOCTOU 窗口：路径策略只保证**检查瞬间**的判定；
    最终提交的安全性依赖 T006 的交换前复核 + 交换后被置换版本哈希核验。
    本模块不声称消除 TOCTOU。

## 1. 威胁清单与处置

### T-PATH-01 路径穿越（`..` / 绝对路径）越出工作区

- **攻击：** 补丁头写 `--- a/../../etc/passwd`，或 CLI 参数传
  `/etc/passwd`、`C:\Windows\…`、`\\server\share\…`，诱使程序读写工作区外文件。
- **处置：** `resolveWorkspacePath` 拒绝一切绝对路径（POSIX、Windows 盘符、
  UNC），拒绝任何位置的 `..` 段（即使 `a/../b` 会在工作区内归一化也拒绝），
  并对解析结果做二次校验（必须位于 `workspaceRoot + sep` 之下）。
- **测试：** 绝对路径 / `../` / `a/../../` / `..\` / `a/../b` 均有拒绝断言。
- **残留风险：** 无（词法层）。但 `workspaceRoot` 自身若被调用方传错，
  本模块无法察觉——见 §0 假设。

### T-PATH-02 符号链接逃逸（symlink escape）

- **攻击：** 工作区内放一个指向 `/etc` 的 symlink 目录 `linkdir`，再以
  `linkdir/passwd` 为目标；或目标文件本身就是指向工作区外的 symlink。
  只检查最终 `lstat` 会漏掉前者（最终文件是普通文件）。
- **处置：** `validateTargetFile` 沿路径逐组件 `lstat`，任一组件是 symlink
  即拒绝（`SYMLINK`）；最终文件本身是 symlink 也拒绝。`validateExchangePeers`
  对双端同样检查。
- **测试：** symlink 文件、symlink 目录 + 其下普通文件、symlink 交换端均有拒绝断言。
- **残留风险：** TOCTOU——检查后、打开前，攻击者进程把某组件换成 symlink。
  本模块不消除该窗口；缓解在 T006（交换前在目标同一目录内复核身份与哈希，
  交换后核验被置换版本；核验失败即回滚/`RECOVERY_REQUIRED`）。

### T-PATH-03 硬链接（hardlink）导致“一写双改”

- **攻击：** 目标文件另有一个硬链接名（如工作区外的备份名或另一路径）。
  写入/交换其中一个名字会静默改变另一个名字看到的内容，破坏“一个文件、
  一个版本”的模型；恢复区也可能因此与目标共享同一 inode。
- **处置：** `validateTargetFile` 与 `validateExchangePeers` 均要求
  `nlink === 1`，否则拒绝（`HARDLINK`）。
- **测试：** `link()` 后 nlink=2 的文件与别名均有拒绝断言。
- **残留风险：** 检查后新建硬链接的 TOCTOU 窗口同 T-PATH-02，由 T006 复核缓解。

### T-PATH-04 目录目标（T4b：裸交换会成功）

- **攻击/事故：** 目标路径是一个目录（空目录或被外部进程替换成目录）。
  T001 探测 T4b 证实：本内核/文件系统上裸 `renameat2(RENAME_EXCHANGE)`
  **可以成功交换一个普通文件与一个空目录**——目录项直接互换，内核不报错。
  若提交提供器不做前置检查，一次误交换会把目录变成文件、把文件变成目录。
- **处置：** `validateTargetFile` 拒绝目录目标（`DIRECTORY_TARGET`）；
  `validateExchangePeers` 要求双端均为普通文件，任一端是目录即拒绝，
  且**不调用 syscall**。该检查是 T006 的强制前置条件（见
  `docs/INTERFACES.md` §4.1），不得以“内核会拒绝”作为替代假设。
- **测试：** 目录目标、文件 ↔ 空目录双向交换端均有拒绝断言。
- **残留风险：** 同样受 TOCTOU 约束；T006 交换后须核验被置换版本哈希。

### T-PATH-05 工作区外写入

- **攻击：** 通过上述任一手段让候选文件、快照、恢复材料或报告落到工作区外
  （如 `~/.ssh/`、系统目录），或让 `patch.diff` 里的路径指向工作区外。
- **处置：** 所有写路径都必须先经过 `resolveWorkspacePath`；
  diff 目标路径由 `validateDiffTargets` 用同一策略校验；本地状态目录
  （`$XDG_STATE_HOME/patchrace/<workspace-hash>/`）的路径由 T003 的存储模块
  负责，同样不得接受未经校验的相对路径拼接。
- **测试：** diff 内 `../../` 与绝对路径目标有拒绝断言。
- **残留风险：** 存储模块（T003）尚未实现；本文件只冻结策略，不实现存储。

### T-PATH-06 多文件 diff 的部分提交

- **攻击/事故：** 一个 diff 声明两个文件，程序只处理了第一个就提交，
  造成“一半补丁生效”的不一致状态；或第二个文件的路径未经校验即被写入。
- **处置：** `validateDiffTargets` 统计 `diff --git` 头与 `---`/`+++` 对数，
  超过一个文件即拒绝（`MULTI_FILE_DIFF`）；rename/delete/new-file/mode-change
  头一律拒绝（`INVALID_DIFF`）。v1.0 只支持单文件原地编辑。
- **测试：** 双 `diff --git`、双 `---`/`+++` 对、rename、delete 均有拒绝断言。

### T-PATH-07 二进制输入

- **攻击/事故：** 目标文件或补丁含二进制内容（NUL 字节、非 UTF-8），
  文本 diff/merge 语义对其无定义；按文本处理会损坏文件或产生不可复现的合并。
- **处置：** 目标文件含 NUL 字节即拒绝（`BINARY_INPUT`）；非 UTF-8 文本
  拒绝（`NOT_UTF8_TEXT`，`TextDecoder` 严格模式）；`Binary files … differ` /
  `GIT binary patch` 的 diff 拒绝（`BINARY_INPUT`）。
- **测试：** 含 NUL 的文件、含无效 UTF-8 字节的文件、两类 binary patch 均有拒绝断言。
- **残留风险：** 以无 NUL 的“类二进制”文本（如高熵 Base64）不在拒绝范围；
  那是内容语义问题，不属于路径层。

### T-PATH-08 非普通文件（FIFO / socket / device）

- **攻击/事故：** 目标是 FIFO 时 `readFile` 会阻塞；是设备文件时读写有副作用。
- **处置：** `lstat` 后 `isFile()` 为假即拒绝（`NOT_REGULAR_FILE`），
  且在拒绝分支**不**尝试读文件。
- **测试：** `mkfifo` 创建的 FIFO 有拒绝断言。

### T-PATH-09 ABA / mtime 误判

- **问题：** 文件被删后重建为内容相同的新文件（inode 变、mtime 变、哈希不变），
  或内容变了但 mtime 被人为改回（哈希变、mtime 不变）。只看 mtime/inode
  会在两种方向上都误判。
- **处置：** SHA-256 是唯一的版本判据；`SnapshotRecord.fileIdentity` 里的
  device/inode/mtime/ctime 只作诊断信息（例如“哈希相同但 inode 变了，提示
  可能发生过删除重建”），绝不能替代内容哈希作 freshness 判断。
  本模块不提供任何以 mtime 为依据的“未变化”结论。
- **测试：** 本模块无直接测试；T003 快照测试须覆盖“改一字节即 stale”
  与“同哈希不同 inode 仍视为同一版本”的语义。
- **残留风险：** SHA-256 碰撞在密码学上可忽略，不列为实际风险。

### T-PATH-10 拒绝语义被放宽（回归风险）

- **问题：** 后续任务为让测试通过而放宽某条拒绝（如允许 `..`、允许 symlink），
  安全承诺无声缩水。
- **处置：** 本文件的拒绝表与 `tests/unit/path-policy.test.ts` 一一对应；
  任何放宽都必须同步修改本文件、测试与计划书，并经独立审查（T013）。
  T002 的失败回退是回退整个工作树，不是放宽语义（见任务卡）。

## 2. 明确未覆盖的写入通道（不得声称已保护）

以下通道**不在** v1.0 保护范围内，本模块对此不作任何断言，使用者必须
关闭、限制或明确标为不受保护（项目书 §0.3、§3.3、计划 §0 规则 11）：

- 任意 Bash / PowerShell 命令直接写文件（`>`, `sed -i`, `python -c` 等）；
- 任意 MCP 插件 / 自定义插件 / 编辑器扩展的直接文件写入；
- 未接入 PatchRace 的 IDE 保存、Git 操作（`git checkout`、`git stash` 等）；
- shell 工具经由适配器之外的路径调用 `apply_patch` / `write` / `edit`；
- 云盘同步目录、NFS、FUSE/虚拟文件系统上的文件（条件提交安全性未验证）；
- Windows 平台提交提供器（T001 未实测，状态 NOT_TESTED）。

## 3. 风险分级（对照计划 §9）

| 威胁 | 级别 | 处置状态 |
|---|---|---|
| T-PATH-01 路径穿越 | P1 | 已防御（本任务，测试覆盖） |
| T-PATH-02 symlink 逃逸 | P1 | 已防御（本任务，测试覆盖；TOCTOU 由 T006 缓解） |
| T-PATH-03 hardlink | P1 | 已防御（本任务，测试覆盖） |
| T-PATH-04 目录目标 / T4b 裸交换 | P1 | 已防御（本任务，测试覆盖；T006 须复用同一前置检查） |
| T-PATH-05 工作区外写入 | P1 | 策略已冻结；存储落点待 T003 实现 |
| T-PATH-06 多文件 diff 部分提交 | P1 | 已防御（本任务，测试覆盖） |
| T-PATH-07 二进制输入 | P1 | 已防御（本任务，测试覆盖） |
| T-PATH-08 非普通文件 | P1 | 已防御（本任务，测试覆盖） |
| T-PATH-09 ABA / mtime 误判 | P1 | 语义已冻结（哈希为准）；测试待 T003 |
| 未覆盖写入通道（§2） | P1 | 明确标注，不声称保护 |

## 4. 已知限制（诚实口径）

1. **TOCTOU 窗口真实存在。** 路径策略是检查瞬间（check-time）的判定；
   检查与使用之间的竞态由 T006 的交换前复核与交换后核验缓解，不由本模块消除。
2. **只覆盖本次实测的平台。** T4b 发现来自本 VM 的 Linux overlayfs +
   内核 7.0.0-44-generic；换文件系统/内核须重新探测，不得假定通用。
3. **`\` 作分隔符是 fail-closed 的过度拒绝。** Linux 上文件名合法含 `\`
   的文件会被拒绝；这是有意的取舍，已在 `path-policy.ts` 模块头注明。
4. **5 MiB / 1 MiB 上限是 v1.0 冻结值。** 超限文件一律拒绝，不做流式处理。
5. **Windows 路径语义只在词法层覆盖**（盘符、UNC、反斜杠视为分隔符）；
   Windows 提交行为本身未实测。
