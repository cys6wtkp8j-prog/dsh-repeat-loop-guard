# dsh-repeat-loop-guard

## 简介

一个给 DeepSeek Harness（DSH）用的防死循环插件：当 agent 反复做同一件事——同一个工具调用连续 5 次、同样的调用交替重复 2 轮、或同一个提问问第 2 次——它会真的拦下来并结束这一轮，然后开新一轮先判断"这次重复有没有影响任务结果"：没影响就换方法继续做完，有影响就立即收工说明。DSH 自带的提醒插件只在第 3/5/8 次重复时"建议"，本插件补的是缺失的那一半：**硬止损 + 归因**。

阈值全部可调，改 `config.json` 即刻生效，不用重启 DSH。

重复调用硬止损插件：**同一工具调用连续 5 次**、**同样的调用交替重复 2 轮（A/B/A/B）**、或**同一个人工提问出现 2 次**时，拒绝该次调用、结束当前轮；随后自动开启新一轮，先判断这次重复是否影响任务结果——没影响就继续把任务做完并在最后说明原因，有影响就立即输出。

DSH 自带的 `@deepseek-ai/dsh-repeat-tool-reminder` 只在第 3/5/8 次重复时**提醒**（README 原文：仅建议，不否决）。本插件补上缺失的那一半：真的拦下来、真的结束这一轮，并强制模型回答"为什么重复、完成度是否因此降低"。

## 行为

| 阶段 | 发生什么 |
| --- | --- |
| 第 `limit-1` 次（工具 4 次 / 提问 1 次） | 调用正常执行，结果里附加一条提醒（`notice` 上下文）：「再重复 1 次，该调用将被拒绝，本轮会被强制结束」 |
| 第 `limit` 次（工具 5 次 / 提问 2 次） | 调用被 **deny**，模型收到停止原因；这一轮在下一步边界被 **reject**，回合以 `blocked` 结束 |
| 交替模式第 2 轮结尾（A/B/A/B 的第 4 次） | 同样直接 deny（交替没有"提前一次"的余量，第 3 次时就已是这一轮的最后一次） |
| 回合结束后 | 插件等 agent 空闲，再用 `followup` 开新一轮，要求模型先判断"这次重复有没有影响任务结果"：没影响就换方法继续做完、把原因放在最后；有影响就立即输出原因与影响面（不调用工具） |

细节：

- 判重口径 = 工具名 + 规范化参数（键排序后的 JSON；提问则比对归一化后的问句文本，大小写/空白/全半角标点不算差异）。
- 两种形态都算重复：**连续**（同一调用第 5 次）与**交替**（A/B/A/B、A/B/C/A/B/C 这种"同样的块重复 2 轮"，`cycleRepeats` 可调）。块内必须至少有两个不同调用，否则归连续口径。
- 提问用"窗口内出现次数"而不是连续：Q1 → Q2 → Q1 也算把 Q1 问了两次。
- 一问一答不算"连续"：用户自己插话（真实 `user` 消息）会清零历史，也不会再补分析轮。
- 被拒绝的调用照样计入（DSH 的 deny 也流经 `tools/post-execute`）。
- `todo_write`、`dtodo`、`memory` 默认不计数（记录类工具重复很正常）。
- 每个 agent 独立计数；子 agent 也受管（它们不会提问，只受工具上限约束）。
- 每个 agent 最多触发 `maxStopsPerAgent` 次止损，防止插件自己把会话拖进循环。
- reject 步骤里已经 claim 的用户消息会回填到下一轮，不丢输入（插件自己的提醒不参与回填）。

## 配置

三层，后者覆盖前者：`DEFAULTS`（内置）→ 本目录的 `config.json` → profile 的 `cordis.patch.yml` 里的 `config`。

**三种改法**：

1. **在 DSH 输入框里敲 `/repeat-guard`**（推荐给日常使用，不改任何文件）：这个 slash 命令由宿主直接执行、不走模型。`/repeat-guard` 空着发送 = 列出当前生效值；`/repeat-guard toolRepeatLimit=3 exclude=todo_write,dtodo` = 改键；`/repeat-guard reset` = 清空所有覆盖、回到内置默认。它写的是本目录的 `config.json`，下一次被计数的调用立即生效，不用重启、不用热载。（注意：`cordis.patch.yml` 里的 `config` 仍是更高优先级的一层，会在回显里提示。）
2. **改本目录的 `config.json`**：改完下一个被计数的调用即生效（不需要重启 DSH，也不需要触发热载）；文件按 mtime+size 缓存，值写错时插件只告警并沿用上一次可用配置，不会把自己搞崩。
3. **profile 的 `cordis.patch.yml`**：优先级最高，见下文的 YAML 段。

> 关于「设置 → 插件」里的表单：插件声明了 `Config` 只是为了拿到**字段引用**（`.volatile()` 就地生效），但当前 DSH 的设置页并不会为本插件渲染出可编辑表单，所以请用上面的 `/repeat-guard` 或直接改文件。

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `toolRepeatLimit` | 5 | 同一工具调用连读几次强制停止（整数 ≥ 2） |
| `askRepeatLimit` | 2 | 同一提问在窗口内出现几次强制停止（整数 ≥ 2） |
| `cycleRepeats` | 2 | 交替块（A/B、A/B/C）重复几轮强制停止（整数 ≥ 2） |
| `maxCyclePeriod` | 3 | 最长识别几拍的交替块（A/B/C = 3 拍） |
| `askWindowSize` | 6 | 统计重复提问时回看最近几次调用 |
| `maxStopsPerAgent` | 3 | 每个 agent 最多触发几次止损（≥ 1），防止插件把会话拖进循环 |
| `historySize` | 32 | 保留多少条最近调用用于判重（≥ 4） |
| `argumentsPreviewChars` | 240 | 提醒/停止文案里参数预览的字符数 |
| `exclude` / `include` | `[todo_write, dtodo, memory]` / `[]` | 不计数 / 只计数哪些工具 |
| `analysisFollowup` | `true` | 停止后是否补一轮归因 |
| `requeueClaimedMessages` | `true` | reject 时把已 claim 的用户消息回填到下一轮 |

也可以整段写进 profile 的 `cordis.patch.yml`（与 `@deepseek-ai/dsh-repeat-tool-reminder` 同一层，`- name: ...` + `config:`），这里的值优先级最高：

```yaml
- name: 'dsh-repeat-loop-guard'
  config:
    toolRepeatLimit: 5        # 同一工具调用连续几次强制停止（整数 >= 2）
    askRepeatLimit: 2         # 同一提问在窗口内出现几次强制停止（整数 >= 2）
    cycleRepeats: 2           # 交替块（A/B、A/B/C）重复几轮强制停止（整数 >= 2）
    maxCyclePeriod: 3         # 最长识别几拍的交替块（A/B/C = 3 拍）
    askWindowSize: 6          # 统计重复提问时回看最近几次调用
    exclude: [todo_write, dtodo, memory]
    include: []               # 非空时只统计这些工具
    argumentsPreviewChars: 240
    maxStopsPerAgent: 3
    analysisFollowup: true    # false = 只停止，不补分析轮
    requeueClaimedMessages: true
```

## 安装

```bash
git clone https://github.com/cys6wtkp8j-prog/dsh-repeat-loop-guard.git   # 或 git@github.com:...（配好 SSH 时）
cd dsh-repeat-loop-guard
dsh plugin --profile desktop add "$(pwd)"
```

包里的 `cordis.patch.yml` 是 bundle patch，装载时会自动插入本行 —— **不要再在 profile patch 里插一次**（重复 id 会让 loader 崩）。DSH Desktop 的 profile 被 Electron 独占时，改为在 profile `package.json` 的 `dependencies` 加 `"dsh-repeat-loop-guard": "link:<本目录>"`、`dsh.profile.bundles` 加同名条目，再 `corepack pnpm install` 并重启。

插件用 `@deepseek-ai/schemastery`（DSH 自带，profile 的 `node_modules` 里已有）声明 `Config`，目的是拿到 `config.field.get()` 这样的字段引用（`.volatile()` 字段改了就地生效）。以 `link:` 方式装到 profile 时，若解析不到该依赖，在插件目录里建一个指向 profile `node_modules/@deepseek-ai/schemastery` 的 junction 即可：`mklink /J node_modules\@deepseek-ai\schemastery <profile>\node_modules\@deepseek-ai\schemastery`。

## 测试

```bash
node test/sim.test.mjs
```

不依赖 DSH 运行时：`test/sim.test.mjs` 用假的 ctx/agent 驱动全部瀑布（pre-execute / post-execute / pre-step / session event），覆盖第 4 次提醒、第 5 次拒绝、pre-step reject、分析轮唤醒、提问 2 次上限、参数变化重置、键序无关、用户插话清零、排除工具、claim 回填、`maxStopsPerAgent`、配置校验，以及 `/repeat-guard` 的参数解析、写文件与命令注册。

（`npm test` 用 `node --test test/`，会为每个测试文件 spawn 子进程；某些沙箱里该 spawn 会被 EPERM 拦住，直接 `node test/sim.test.mjs` 即可。）

## 实测记录（2026-12-13，本机 DSH 0.2.2-rc.5）

装好当天在真实会话里跑了两次受控探针（子 agent 连续用相同参数调 `ops_status`）：

- 第 4 次调用后模型收到：`[repeat-loop-guard] 提醒：用相同参数连续调用 ops_status 4 次（参数：{}）。再重复 1 次，该调用将被拒绝，本轮会被强制结束。`
- 第 5 次调用被拒，错误原文：`Error: [repeat-loop-guard] 已强制停止：用相同参数连续调用 ops_status 5 次（参数：{}），达到上限 5 次。本次调用被拒绝，当前轮即将结束。…`
- 当前轮随即结束，插件用 `followup` 唤醒新一轮并投递"先判断、再取舍"的指令：重复**没影响**任务结果就换方法继续做完、最后说明原因；**影响了**就直接输出原因与影响面。

安装方式实测：`plugin_manager install_bundle`（`link:` 到本目录）返回 `application: "restart-required"`，但 profile 的 manifest 刷新实际上**热生效**了——随后用 `cordis_inspect_query`（provider `Config`）能查到 `include:dsh-repeat-loop-guard` 行，子 agent 探针也立刻触发了拦截，全程没重启 DSH。

**改代码后怎么让它生效（踩过坑）**：`dsh-hmr` 只在 profile patch 文件或 profile `package.json` 的**内容**变化时跑 `reconcileProfile()` 去比对磁盘与已加载模块（`dsh-hmr/src/index.ts:401` 的 `refresh`），单纯 `touch` 或改写插件自己的 `index.js` 既不触发 refresh、刷新后也会因 `inputs` 未变提前 return。实测有效的做法：往 `~/.dsh/profiles/desktop/cordis.patch.yml` 追加一行注释（例如 `# reload-token: <时间>`），4 秒内旧模块被 evict、插件以新代码重启。判别"新版是否已热载"的探针：让子 agent **交替**调 `ops_status` / `working_directory`，v0.2 会在第 4 次 deny，v0.1 全放行。

交替检测实测（2026-12-13，v0.2）：`ops_status → working_directory → ops_status → working_directory` 的第 4 次被拒，原文：`Error: [repeat-loop-guard] 已强制停止：同样的调用交替重复了 2 轮（ops_status → working_directory，参数始终相同），达到上限：重复 2 轮。…`

止损后继续实测（v0.3）：子 agent 被要求"先连打 `ops_status` 热身、再创建 `guard-resume-check.txt` 并读回"。第 5 次被拒 → 本轮结束 → 分析轮判定"这次重复没有影响任务结果"（热身是任务的一部分，交付物未受影响）→ **在同一轮里继续**创建文件、读回确认（文件实际落盘 3 字节 `ok`）→ 最后单独一行写 `重复原因：热身步骤要求故意连续调用无参数 ops_status…`。即"没影响就继续、原因放最后"这条链路是通的。

配置热生效实测（v0.4）：把 `config.json` 的 `toolRepeatLimit` 从 5 改成 3，**不重启、不触发热载**，再让子 agent 连打 `ops_status`：第 2 次收到提醒、第 3 次被拒，原文 `…连续调用 ops_status 3 次（参数：{}），达到上限：连续 3 次。…`。改回 5 后阈值随之复原。

配置链路实测（v0.5）：在 profile `cordis.patch.yml` 写入 `- id: dsh-repeat-loop-guard` / `config: {toolRepeatLimit: 3}`（即设置表单会持久化到的同一落点），子 agent 探针拿到 `blocked_at=3`；删掉该行恢复默认后复测，探针在第 5 次被拒（`blocked_at=5`），说明「profile config → 插件读取」这条链路是通的。实现上有一个坑：声明 `Config` 后 `apply(ctx, config)` 收到的是**字段引用**而不是取值（`JSON.stringify` 为 `{}`），必须按 `config.field.get()` 读（见 `dsh-doc` 的 `references/configuration.md`），本插件的 `layerEntries()` 已统一解引用，因此 `.volatile()` 字段改了就地生效。而「设置 → 插件」页目前不会为本插件渲染表单，日常改用 `/repeat-guard` 命令（它直接写 `config.json`，与上述 patch 层是同一套读取逻辑，只是优先级低一层）。

## 已知边界

- 停止的是**当前轮**，不是进程本身：DSH 的 turn 模型里"下一次进程"就是下一轮，插件在轮结束后立刻用 `followup` 把它拉起来。
- 交替检测只看"同样的块重复了几轮"：A/B/A/B 是 2 轮，所以 `cycleRepeats: 2` 时第 4 次就停，没有"提前一次"的预警余量；想宽容到 3 轮把 `cycleRepeats` 设成 3。
- 散落的重复不会累计：`A, X, A, Y, A` 里那三次 A 既不是连续也不是交替，不触发。
- `analysisFollowup` 的那一轮如果模型又重复，会再触发一次止损，直到 `maxStopsPerAgent`。
