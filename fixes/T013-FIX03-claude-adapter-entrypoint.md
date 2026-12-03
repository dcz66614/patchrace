# T013-FIX03 — 修复：Claude 适配器入口旧式比对，符号链接调用时静默退出 0

- **TASK_ID:** P037-T013-FIX03
- **级别：** P1（审查 `reviews/T013_REVIEW.md` §4 P1-03；TASK_INDEX 点名由 T013 裁决，裁决：须跟进）
- **BASE_COMMIT:** `1a5d3b889f56c02fc0979f5f6fbcede6a33bd8dc`（冻结候选；以总控派发时的实际 base 为准）
- **输入：** 本任务卡、`reviews/T013_REVIEW.md` §4 P1-03、
  `src/adapters/claude-code.ts`（末尾 `isEntryPoint()`）、
  `src/cli/index.ts`（T012-FIX01 的做法，照抄其模式）、
  `tests/integration/cli-entry.test.ts`（子进程测试模板）

## 缺陷

`src/adapters/claude-code.ts` 的 `isEntryPoint()` 用
`resolve(invoked) === self` 直接比对，不解析符号链接。经符号链接调用时
`main()` 从不执行，进程 exit 0、stdout/stderr 均 0 字节。Claude Code 收到
空 stdout + exit 0，视为 hook 成功且无决策——PreToolUse hook 静默不跑，
工具调用在**无任何保护、无任何信号**的情况下直写目标（fail-open）。
与 T012-FIX01 的 CLI 缺陷同类，但后果更重。

## 复现步骤（审查已实测，`npm run build` 后）

```bash
ln -s dist/src/adapters/claude-code.js /tmp/t013-claude-hook-link.js
echo '{"hook_event_name":"PreToolUse","tool_name":"Read","tool_input":{"file_path":"/tmp/does-not-matter.txt"},"cwd":"/tmp"}' \
  | node /tmp/t013-claude-hook-link.js --hook-event PreToolUse
# 实际：exit 0，stdout 0 字节，stderr 0 字节
# 对照（直接调用 dist/src/adapters/claude-code.js）：exit 0，stdout 690 字节 hook JSON
```

触发条件：hook 命令经符号链接调用（全局安装、共享 hooks 目录等）。
`examples/claude-code-settings.json` 用直写路径，示例本身不受影响。

## 改动范围

- 仅 `src/adapters/claude-code.ts` 的入口判断：照 T012-FIX01 的模式——
  invoked 路径先 realpath 再比对；加同文件（dev+ino）比对覆盖硬链接；
  加 fail-loud 守卫：已确定是作为本 hook 被调用、却未被识别时，stderr
  报错 + exit 2（不得静默 exit 0）。守卫须足够窄：import 本模块的测试与
  其他脚本不得误触发（判定只看解析后路径，不看 basename）。
- 测试：新增子进程回归测试，仿 `tests/integration/cli-entry.test.ts`
  （直接/相对/绝对/符号链接/硬链接调用均有 hook JSON 输出；import 不触发）。
- **禁止修改：** 适配器 hook 逻辑、其余生产源码、计划/项目书、T001–T012 证据。

## 验收命令

```bash
npm run typecheck          # exit 0
npm test -- --run adapters/claude   # 全部通过，含新增回归
npm test                   # 全量通过（冻结时 339；以验收时实测为准）
```

另须按上节复现步骤手工跑一遍符号链接调用并附输出（须有 hook JSON）。

## 完成定义

- 符号链接调用与直接调用输出一致（hook JSON + exit 0）；
- 未识别的 hook 调用大声失败（stderr + exit 2），永不静默 exit 0；
- 交接含复测日志与新增测试编号。

## 失败回退

回退到 BASE_COMMIT。
