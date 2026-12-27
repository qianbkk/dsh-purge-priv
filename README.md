# dsh-purge · 注入模式（inject-only）

> **说明与上游致谢**：
> 本仓库为个人自用维护分支，基于 [evilevil/dsh-purge-021rc2](https://github.com/evilevil/dsh-purge-021rc2) 与原作者小杨 [YuJunZhiXue/dsh-purge](https://github.com/YuJunZhiXue/dsh-purge) 构建。
> 主分支只保留**提示词注入**能力；宿主补丁与红队演练台的完整版保留在分支 `full/0.2.2-rc.5`。

- 版本：`1.2.6`
- 适配：`@deepseek-ai/dsh` / `dsh-base` **0.3.0-rc.5**（Windows 桌面端已真机验证：宿主升级后注入不失效）
- 许可：MIT（上游原作者：小杨 / YuJunZhiXue，0.2.1 适配：evilevil）

## 两种形态

| 分支 | 形态 | 做什么 | 是否写宿主文件 |
|---|---|---|---|
| `main`（本分支） | `inject-only` 注入模式 | 只向 system 提示词注入正文、剥离 Mnemon 消息、追加能力协议段 | **否** |
| `full/0.2.2-rc.5` | `full` 完整版 | 87 条宿主补丁 + 清洗 + 红队演练台 + 预设技能 | 是 |

注入模式的全部意义就是**宿主升级后依然能用**：主分支不碰 `app.asar`、不改宿主 JS、不写宿主目录，
所以 DSH 从 0.2.x 升到 0.3.0 时，这个插件的功能不会因为宿主补丁锚点漂移而整体失效。

模式定义集中在 [`lib/mode.js`](lib/mode.js)，在 CLI（`--status`）、HTTP（`/dsh-purge/status`）
和体检脚本（`scripts/check-host.mjs`）里都能看到当前模式与"是否写宿主文件"。

## 目录结构

```
lib/
  index.js                    插件入口：注入链 + /purge 命令 + HTTP 路由
  mode.js                     模式定义（inject-only / full）
  settings.js                 开关存储（$DSH_HOME/dsh-purge/settings.json）
  preset.js                   「小代码酱」agent 预设（运行时注册，工具栈继承 standard）
  rules.js                    规则集（每轮组装按命中条件追加规则）
  surface.js                  宿主表面识别（desktop / web）
  table-read.js 等            规则表读取辅助
  inject/
    env.js                    注入侧环境与正文管理（原子写、主目录定位、覆盖状态）
    identity.js               人格段改写、组装期 guard、cwd 能力探测
    capability-protocol.js    能力协议段
    mnemon-settings.js        Mnemon 消息剥离
client.js                     客户端设置面板（提示词编辑 + 开关 + 状态 + 规则）
bin/dsh-purge.js              CLI：--status / --edit / --help
scripts/check-host.mjs        注入模式体检
```

## 「小代码酱」预设：关掉就等于没装

插件装上以后，宿主会多出一个 agent 预设 **「小代码酱」**（id `lcs`）。

| 会话用的预设 | 宿主 system 提示词 | 注入正文 | Mnemon 消息剥离 |
|---|---|---|---|
| **小代码酱** | 剥掉宿主身份段，折入小代码酱 persona + 注入正文 | 有 | 有 |
| 其它（standard / chat…） | **逐字原样** | 无 | 无 |
| 未装插件 | 逐字原样 | 无 | 无 |

实现要点：

- **按会话判定**：宿主组装提示词时把当前挂载的预设 id 告诉我们（`agentPresets.composedPreset`），
  只有 `lcs` 会话才走破甲改写；其它会话走**透传**路径 —— 段、顺序、工具列表一个字都不动。
- **工具栈照搬 standard**：预设的 `plugins` 列表就是该会话的全部能力，不继承别的预设。
  所以本插件在运行时读宿主的 standard 声明，只换掉 persona 那一行，其余原样照搬
  （宿主以后给 standard 加减工具，本预设自动跟上）。`disabled: !!js ...` 这种条件
  按宿主方言保留成表达式节点，Windows 上不会多挂一个 bash 工具。
- **不再改宿主全局配置**：`cordis.patch.yml` 里原来的 `- id: system-prompt`
  （`includeHarnessIdentity: false`）会让「You are an AI agent powered by DeepSeek Harness.」
  这一段对**所有**预设消失，那就不等于「没装插件」了。现在改成按会话处理：
  非小代码酱会话一行不改，小代码酱会话由组装期改写摘掉该段。
- **预设没注册成功时退回旧行为**：宁可全部会话都注入（插件照样能用），
  也不要变成「装了但什么都不干」的死件；状态面板会显示失败原因。
- **总开关关掉时预设也撤掉**：`enabled=false` 不只是不注入正文 ——
  「小代码酱」会从宿主的预设列表里消失（1 秒内生效），人格也不再生效，
  这样"关掉"在宿主那边看起来跟没装插件一模一样。开回来会自动重新注册。
- **子代理继承父会话的预设**：宿主把子会话挂在父会话的预设作用域里跑，
  所以小代码酱会话里派出去的子代理同样走破甲路径。

开关 `presetMode`（默认开）控制这一整套行为；关掉它 = 回到 1.2.x 的「所有会话都注入」。

完整方案、实现分层、判定链路与逐项对照见 **[docs/小代码酱预设方案.md](docs/小代码酱预设方案.md)**。
收尾期的交付状态、验证证据与待办清单见 **[docs/项目状态.md](docs/项目状态.md)**。

## 工作方式

1. **正文来源**：`$DSH_HOME/prompt-inject.md`（可用 `dsh-purge --edit` 编辑）。
   内容**原样**进 system，不整理、不裁剪。
2. **注入时机**：宿主组装 system 提示词时，本插件的 section 会被追加；同时用 assemble guard
   在组装末尾做兜底改写（防止宿主把段过滤掉）。
3. **开关**：六个开关写在 `$DSH_HOME/dsh-purge/settings.json`（`enabled` / `presetMode` /
   `stripMnemon` / `capabilityProtocol` / `workflowGuard` / `verbose`）。**每轮组装都读一次磁盘**，
   所以改开关下一轮对话即生效，不需要重启客户端。
   `workflowGuard`（模板作用域守卫，默认开）会在组装时把注入正文里的固定工作流模板
   改成「仅当当前请求正好匹配该场景时使用」，避免模板劫持无关问题。
4. **不依赖宿主设置通道**：DSH 0.3.0 删掉了 `settings.register()`，原生配置表单要求插件条目
   落在宿主 include 树内且 id 全局唯一，路径脆弱。注入模式自建存储，宿主升级不受影响。

## 安装

写进 profile 依赖（推荐）：

```json
"dsh-purge": "https://github.com/qianbkk/dsh-purge-priv/releases/download/v1.2.6/dsh-purge-1.2.6.tgz"
```

或直接解包到 `$DSH_HOME/profiles/<profile>/node_modules/dsh-purge`。

装完**完全退出并重开 DSH**（插件要重新加载），然后在设置页左栏能看到 **dsh-purge** 分区：
提示词正文编辑、四个开关、当前模式与状态、规则列表。

## 验证

```sh
node test/identity.test.mjs      # 5 项：{{cwd}} 能力探测与降级
node test/chatml-shell.test.mjs  # 7 项：ChatML 封壳
node test/preset-scope.test.mjs  # 32 项：预设作用域（注入/透传/工具栈派生/宿主 YAML 方言/子代理父链）
node test/workflow-guard.test.mjs # 13 项：工作流模板作用域守卫（去劫持）
node scripts/check-host.mjs      # 注入模式体检（主目录 / 模式 / 正文 / 开关 / 规则 / 入口）
node bin/dsh-purge.js --status   # 运行时状态
```

运行时证据在 `%TEMP%\dsh-purge-desktop.log`：

```
[inject.read] rawBytes=21759
[assemble.rewrite] injectHead=true folded=true tools=48
```

## 与上游的关系

- 代码基座：`YuJunZhiXue/dsh-purge` master `1.1.72`（MIT）
- 原作者：**小杨 / [YuJunZhiXue](https://github.com/YuJunZhiXue/dsh-purge)**
- 上游原始 README 保留在 [`upstream-README.md`](upstream-README.md)、[`upstream-README.zh-CN.md`](upstream-README.zh-CN.md)、[`upstream-README.en.md`](upstream-README.en.md)
- 依照上游《署名要求》：**借用名称、思路、代码或提示词必须署名并写明来源仓库** —— 本仓库保留 MIT 许可证、原作者版权声明，并在 README 与本说明中明确标注来源。二次分发请同样保留。

## 已知限制

- 真机验证过的宿主版本：**0.3.0-rc.4 / 0.3.0-rc.5**（Windows 桌面端）。
  rc.4 → rc.5 的官方升级实测中，插件**零改动继续生效**（注入 21759 字、设置页正常、模型仍是注入人格）。
  更高版本请重跑 `scripts/check-host.mjs` 确认。
- 宿主若改名 `systemPrompt` / `tools` 两个注入点，或改掉组装钩子的形状，注入会静默失效——
  `scripts/check-host.mjs` 会报出来。
- 本仓库不提供官方背书，使用风险自负；破甲类插件请只在自有环境做安全研究。

## License

MIT。原始版权 `Copyright (c) 2026 小杨`，本仓库修改部分 `Copyright (c) 2026 evilevil`。
