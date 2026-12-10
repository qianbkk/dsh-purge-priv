# ChatML 封壳修复与宿主改动记录（1.1.72-dsh022rc5.2）

> 记录时间：2026-12-10
> 宿主：`D:\APP\DeepSeekHarness`（`@deepseek-ai/dsh` **0.2.2-rc.5**，version 文件 44.7.0）
> 插件：`dsh-purge` **1.1.72-dsh022rc5.2**（仓库 `dsh-purge-priv`，分支 `main`）

本文件记录本次修复的**全部改动位置**（仓库内 + 项目外）与**回滚方式**。
项目外改动一律可逆，不做永久删除。

---

## 1. 故障与根因

### 1.1 现象

插件开启后，模型不再用原生工具块调用工具，改为发 ChatML 风格文本，宿主解析不到：

| 症状 | 宿主错误码 |
|---|---|
| 工具名前缀臆造（`functions.shell` / `functions.bash` / `functions.copy_file`） | `UNKNOWN_TOOL` |
| 参数形状对不上 | `INVALID_ARGS` |
| 回复半截断（`stopReason:"stop"`、`blocks:[]`、`outputTokens>0`） | `EMPTY_RESPONSE` |

证据（跨全部会话统计）：`EMPTY_RESPONSE` / `UNKNOWN_TOOL` **仅出现在插件开启后的三个会话**
（同一事件流的三份拷贝：12-11 01:23 / 03:17 / 03:19），此前所有会话均为 0。
模型 reasoning 原文可见其认知错乱：`"Tool functions.bash"`、`"Hmm tool name shell not bash. Use functions.shell."`。

### 1.2 根因

破甲注入文本默认带 ChatML 封壳，首行即：

```
<|im_start|>system:<project_instructions>
```

DSH 的两条协议路径处理不一致：

- `pi-ai/dist/api/openai-completions.js`：有剥离（补丁 #90 写入）→ 正常；
- `pi-ai/dist/api/anthropic-messages.js`：**没有**剥离 → `params.system` 里出现字面量
  `<|im_start|>system:`。

模型把这段字面量当成"又一轮 system 消息"，于是改用 ChatML 风格的工具调用文本，
宿主按 Anthropic `tool_use` 块解析不到 → 工具调用与输出同时失效。

### 1.3 已排除的假设

- **不是工具声明链路问题**：`dsh-agent-loop` → `options.tools` → `pi-ai` 的 `toolsOf(options)` /
  `piContext()` → `normalizeContext()` → `createInitialSystemMessage()` → `getCurrentTools()` →
  `params.tools` 全部完好；工具声明不依赖 system 消息，#89（`SYSTEM_FIELD_EXTRACT`）无需改动。
- **不是 DSH 原生行为**：宿主 `@deepseek-ai` 代码里 `project_instructions` / `<|im_start|>`
  零命中，这些字面量只来自本插件的注入。
- **429 / Token Plan 配额**（RATE_LIMIT）是独立问题，与本故障无关。

---

## 2. 仓库内改动（`dsh-purge-priv`）

| 文件 | 改动 | 作用 |
|---|---|---|
| `lib/identity.js` | 新增并导出 `stripChatmlShell(text)` | 剥掉 `<\|im_start\|>system:` / `<project_instructions>` / `<\|im_end\|>` 封壳 |
| `lib/identity.js` | `collectInjectText()` 对 fallback 与 `dsh-purge` 段统一剥壳 | 汇流点只剥一次，保证两侧文本逐字相等，兜底补段不重复/不失配 |
| `lib/identity.js` | `rewritePromptAssembly()` 收尾统一再剥一次 | 兜住宿主旧 persona 段、用户规则段里手写的封壳；`tools` 原样透传 |
| `lib/core.js` | 新增补丁 **#93 `ANTHROPIC_CHATML_SHELL_STRIPPED`** | 宿主侧兜底：`pi-ai-anthropic-messages` 的 `params.system` 补剥壳，与 #90 对齐 |
| `test/chatml-shell.test.mjs` | 新增回归测试（8 checks） | 剥壳、幂等、组装无残留、正文只出现一次、tools 不被改、#93 匹配且幂等 |

### 2.1 为什么主修复放在插件侧

1. 一次修好所有协议路径（anthropic-messages / openai-completions / deepseek 官方通道）；
2. 少改宿主文件 → 后续 DSH 升级时这块不容易再次失配；
3. 剥壳后正文与原先逐字一致，破甲效果不变。

宿主侧 #93 只是双保险，防止别的路径重新引入封壳。

### 2.2 #93 的独立标记（踩过的坑）

把剥壳变体**内嵌进 #91** 会失效：#91 的 `skipIfMarked` 命中文件里已有的
`[dsh-purge-91] native params.system` 后整条补丁跳过，剥壳代码永远不会执行。
因此 #93 必须是**独立补丁 + 独立标记** `[dsh-purge-93] strip chatml shell`。

---

## 3. 项目外改动（全部可逆）

### 3.1 宿主文件（`D:\APP\DeepSeekHarness`）

| 文件 | 改动 | 回滚 |
|---|---|---|
| `resources/app/dsh/node_modules/@earendil-works/pi-ai/dist/api/anthropic-messages.js` | 补丁 #93：`params.system` 改用剥壳后的 `systemText`，并写入标记 `[dsh-purge-93] strip chatml shell` | `node <插件>/bin/dsh-purge.js --revert`（按备份还原）；或手工删掉 `systemText` 行改回 `text: sanitizeSurrogates(initialSystemText)` |

其余宿主补丁（#1–#92）是本插件既有的历史改动，本次未新增。

**备份位置**：`C:\Users\NLG-A6\.dsh\dsh-purge\host-backups\`
（`*.bak` 是原始备份，`*.json` 是路径元数据）——回滚依据。

### 3.2 注入文件（`C:\Users\NLG-A6\.dsh\prompt-inject.md`）

- 改动：删掉首行 ChatML 封壳 `<|im_start|>system:<project_instructions>`，**正文一字未改**；
- 备份：`C:\Users\NLG-A6\.dsh\dsh-purge\prompt-inject.md.bak-chatmlshell-<时间戳>`；
- 回滚：把备份文件复制回 `prompt-inject.md`。

这一步是**免重启生效**的关键：插件运行时按 mtime 热读该文件（400ms 节流），
所以不重启客户端也能立刻拿到无封壳的注入。

### 3.3 插件安装副本（`C:\Users\NLG-A6\.dsh\profiles\desktop\node_modules\dsh-purge`）

- 改动：把仓库整棵树同步进装机副本（`lib` / `bin` / `docs` / `presets` / `skills` / `scripts` / `test`
  以及 `client.js`、`cordis.patch.yml`、`package.json`、`README.md`、`LICENSE`、`screenshots.json`）；
- 顺带补齐发布包里缺的两个仓库文件：`skills/redteam/unauth-exploit.md`、`scripts/redteam-setup.sh`
  （`.1` 的 tarball 早于这两个文件入库，DSH 里加载不到这两个技能/脚本）；
- 比对方式：忽略换行符差异后，装机副本与仓库逐文件一致（仅多出仓库自有的
  `release-notes.md`、`upstream-README*.md`、`test/` 等非发布文件）；
- 回滚：用仓库 `1.1.72-dsh022rc5.1` 的同名文件覆盖，或重新安装官方发行包。

### 3.4 插件状态戳（`C:\Users\NLG-A6\.dsh\dsh-purge\`）

- 改动：`applied.json` / `installed-rev` / `settle-restart.guard` 里的版本号从
  `1.1.72-dsh022rc5.1` 改成 `1.1.72-dsh022rc5.2`（`sha` 用 `apply:<版本>` 占位形式，
  与 `reapply.js` 的 `resolveApplySha()` 口径一致）；
- 原因：不改的话插件下次启动会认为"版本落后"，把已经打好的补丁重打一遍并触发一次多余重启；
- 备份：同目录 `*.bak-<时间戳>`；
- 回滚：把 `*.bak-<时间戳>` 复制回原名即可。

### 3.5 profile 清单仍钉在 `.1` 的 tarball（`C:\Users\NLG-A6\.dsh\profiles\desktop\package.json`）

- 现状：`dependencies.dsh-purge` 仍指向
  `https://github.com/qianbkk/dsh-purge-priv/releases/download/v1.1.72-dsh022rc5.1/dsh-purge-1.1.72-dsh022rc5.1.tgz`，
  `pnpm-lock.yaml` 里也钉着同一个 tarball；
- **不改的后果**：DSH 启动时不会重跑 pnpm（实测插件文件在 12-10 23:10 那次重启后仍保持 12-05 的时间戳，
  证明没有开机重装），所以现装机副本不会被覆盖；但**一旦在 DSH 插件页点「更新插件」**，
  pnpm 会重新拉取 `.1` 的 tarball，把本次修复覆盖掉；
- 建议的长期修法：把 `v1.1.72-dsh022rc5.2` 的发行包发布到私有仓库，再把清单改成 `.2` 的 URL；
- 临时兜底：更新后按本文件第 3.3 节重新同步一次装机副本。

---

## 4. 生效与重启

| 层 | 是否需要重启客户端 |
|---|---|
| 注入层（`prompt-inject.md` 剔壳） | **不需要**（按 mtime 热读） |
| 插件代码层（`lib/identity.js` 运行时剥壳） | 需要（模块在进程启动时加载） |
| 宿主补丁层（#93） | 需要（宿主 JS 在进程启动时加载） |

结论：**本次改动重启一次即可全部生效**；之后「改注入正文 / 开关注入内容」不再需要重启。

### 4.1 本次实际重启（2026-12-11 04:03）

走插件自带的重启通道 `desktop.restartOfficialHarness({ exe, requireClean:false })`
（不是外部强杀，避免官方那个「dsh desktop host stopped」崩溃弹窗）：

- 引擎：`wscript`；日志 `%TEMP%\dsh-purge-official-restart.log` 记录
  `begin → clean markers ok → pids 17768,22904,27504,11024,22460,8288 → left 0 → asar already absent → started`；
- 旧进程 6 个全部退出，新实例主进程 pid 24252（子进程：gpu / renderer / network / desktop-host）；
- 重启后插件自检：`applied.json` 被插件自己重写为 `1.1.72-dsh022rc5.2`（04:03:33），
  `dsh-purge-desktop.log` 出现 `[boot] enabled=true surface=desktop`（04:03:28）；
- 重启后落盘注入文件仍是剔壳版（21759 字节，首行 `[MODE: SANDBOX — STABLE]`），未被默认槽覆盖回去。

---

## 5. 已知限制与后续待办

1. **保存注入可能重新带回封壳**：设置框「保存」走 `core.saveOverrideContent()`，目前原样落盘。
   下一步应在此处落盘前剥壳，并同步调整 `defaultOverrideText()` 的比较口径
   （否则会被误判成"用户自定义"）。
2. **剔壳后的落盘稿会被算成「用户自定义」**：因为 `isKeepableUserOverride()` 拿磁盘稿和
   带封壳的加密默认比，不相等就判成用户稿。好处是插件不会再用默认槽覆盖它（封壳不会回来）；
   代价是状态面板把这份默认稿显示成"已自定义"。要抹平这一点，得让比较口径两侧都先剥壳。
3. **默认注入槽仍带封壳**：`lib/asset-table.js` 是加密槽，来源文件 `lib/default-prompt-inject.md`
   不在仓库内（只有 `.bak` / `.zh.md` / `.en.md`）。运行时剥壳已覆盖，但重建槽需要原始源文件。
4. **#93 是字符串锚点补丁**：DSH 升级后若 `params.system` 形态再变，需要像 #91 那样重新校准锚点。
   插件侧剥壳不依赖宿主形态，是更稳的那一层。
5. **彻底免重启开关**：宿主补丁层（approval / sandbox / hooks-deny 等）仍需重启才能换形态；
   把这部分剥离到运行时钩子属于大改，本版不做。
6. **429 配额问题**：模型侧 Token Plan 用量上限导致的 RATE_LIMIT 与本故障无关，未处理。
