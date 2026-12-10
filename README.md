# dsh-purge · DSH 0.2.2-rc.5 适配与更新修复版（自用）

> **说明与上游致谢**：
> 本仓库为个人自用维护分支，基于 [evilevil/dsh-purge-021rc2](https://github.com/evilevil/dsh-purge-021rc2) 与原作者小杨 [YuJunZhiXue/dsh-purge](https://github.com/YuJunZhiXue/dsh-purge) 构建。
> 完整保留原版全部 23 项红队技能、提示词注入与补丁功能，并重点修复了 Windows 桌面端官方更新时因目录句柄占用导致的 WinError 32 升级失效问题。

- 版本：`1.1.72-dsh022rc5.4`
- 适配：`@deepseek-ai/dsh` / `dsh-base` **0.2.2-rc.5**（Windows / macOS）
- 基线：0.2.1-rc.3 / 0.2.0-rc.2 仍可用（锚点均为多形态，向后兼容）
- 许可：MIT（上游原作者：小杨 / YuJunZhiXue，0.2.1 适配：evilevil）

## 管理面在 DSH 设置里

`1.1.72-dsh022rc5.4` 起，DSH「设置」左栏多出 **dsh-purge** 一项：

- 五个开关：启用破甲注入 / 剥离 Mnemon 消息 / 能力协议段 / 详细日志 / 启动时自动打补丁；
- 状态区：插件版本、已应用补丁数、待应用补丁数；
- 动作：重新应用补丁、还原补丁。

开关写在宿主设置命名空间 `dsh-purge` 里（服务端 `lib/settings-namespace.js` 注册，
客户端 `ctx.configForms` 写入，两边同源），**改开关不需要重启客户端**，下一轮对话即生效。
原来的侧栏 dsh-purge 面板与三个工具（`purge_status` / `purge_apply` / `purge_revert`）都保留。
首次升级到这一版需要重启一次客户端（改的是客户端资源）。

细节见 [docs/插件机制原理与维护指南.md](docs/插件机制原理与维护指南.md) §7。

## 0.2.2-rc.5 适配（本版重点）

上游 `YuJunZhiXue/dsh-purge` 已删库，0.2.1 的补丁表在 0.2.2-rc.5 上大面积落空。本版逐条重新校准锚点：

- **验收**：在 rc.5 未打补丁宿主（`app.asar` 解出的 336 个 `@deepseek-ai` 包）上完整 apply →
  **65 applied / 0 pending / 0 skipped / 21 na**，47 个被改文件 `node --check` 全过。
- **重校准 13 条**：#13/#14/#35（escalation 改用 `SandboxEscalationError`）、#17（`editIntent` 合并）、
  #18（`post-execute` 无 `block` 分支）、#40（`return` 多一层 `tools`）、#54（搬包
  `dsh-deliverable-file-references`）、#60（搬包 `dsh-tool-executor-ptc`）、#62（管线拆到
  `dsh-tools/lib/pipeline.js`）、#67（缩进 4→5 tab）、#74/#87（`assemble` 改对象参数）、
  #56/#77（前端 `rewind` 整体移除 → `na`）。
- **修掉旧 bug**：#18/#67/#74 原先把多锚点写成 `replacements[i].patterns`，引擎不识别
  （只认补丁级 `patterns` + `p.replace`），已改正。
- 详见 [CHANGELOG.md](CHANGELOG.md) 与 `ADAPTATION-NOTES.md`。

## 为什么需要这一版

0.2.1 改了提示词变量的注册范围：agent-loop 只注册 `provider` / `model`，**不再注册 `cwd`**。而 1.1.72 的 `lib/identity.js` 会无条件把 `deployment:persona-suffix` 换成 `Your working directory is {{cwd}}.`。结果是**每一轮对话在发出模型请求之前**就抛：

```
unknown prompt variable "[cwd]" in section "deployment:persona-suffix";
registered variables: provider, model
```

补丁面板这时是全绿的，因为崩点在提示词组装，不在补丁。

## 修了什么

对应上游 issue：[#114](https://github.com/YuJunZhiXue/dsh-purge/issues/114)、[#126](https://github.com/YuJunZhiXue/dsh-purge/issues/126)、[#136](https://github.com/YuJunZhiXue/dsh-purge/issues/136)、[#132](https://github.com/YuJunZhiXue/dsh-purge/issues/132)、[#119](https://github.com/YuJunZhiXue/dsh-purge/issues/119)、[#127](https://github.com/YuJunZhiXue/dsh-purge/issues/127)、[#121](https://github.com/YuJunZhiXue/dsh-purge/issues/121)。

| 问题 | 根因 | 修法 |
|---|---|---|
| **#114 / #126 / #136** 每轮 `unknown prompt variable "{{cwd}}"` | 0.2.1 不再注册 `cwd` 变量，`identity.js` 却硬写 `{{cwd}}` | `lib/identity.js` 增加能力探测：`assembled.variables` 没有 `cwd` 就降级为静态文案 `Your working directory is the current workspace.`；组装末尾再兜底把任何残留 `{{cwd}}` 落成字面量。可用 `DSH_PURGE_CWD=variable\|static` 强制 |
| 同一 bug 的第二入口 | 插件自己的 `cordis.patch.yml` 里也写着 `personaSuffix: ... {{cwd}}.` | 改成 `personaSuffix: ""`，后缀统一由 identity 层决定 |
| **#132** 应用后「清洗没有写进全部宿主，已取消重启」、`#40` 落成 skipped | 0.2.1 的 `system-prompt` 在 assemble 后新增 `requiredContexts` 过滤，旧 pattern 全不命中 | patch `#40` 增加 0.2.1 形状的 pattern + replacement，保留 `requiredContexts` 语义 |
| **#119** 桌面端点「应用」后 `dsh: fatal load failure` | `desktop.js` 同步函数调 async `atomicCopyFile()` 没 `await`，Node 24 升级成 uncaughtException | 函数改 async、补 `await`，`core.js` / `index.js` 调用点同步 |
| **#127 / #106** 应用后一份 `.bak` 都没有，还原/卸载失效 | `HOST_SYNC` 白名单漏 `closeSync` → `hostFs.closeSync` 未定义 → 占位句柄泄漏 → EPERM 静默失败 | 白名单补 `closeSync / fsyncSync / truncateSync / writeSync / futimesSync / utimesSync` |
| **#121** Ctrl+Enter 插话静默失效 | 1.1.71 的 `#86` 把 `case "steer"` 改成 `followup`，与 `steer()` 的 next-step 冲突 | 1.1.72 已修正为 `agent.steer`；本版在真机确认落盘 |
| 红队预设注册失败（社区 fork 的修法） | `presets/redteam/agent.cordis.yml` 的 `toolFilter.deny` 列了未注册的 `workflow / ralph`，`tools.restrict()` 直接抛 `unknown global tool` | 移除 `toolFilter`，子代理隔离改由 `maxDepth: 1` 保证 |
| **Windows 桌面端官方更新失效（WinError 32）** | 升级脚本与 launcher 继承 DSH 安装目录作为当前工作目录（CWD），且仅按进程名结束进程；残留子进程与 WSH 自身持有着安装文件夹句柄，导致更新器重命名目录报共享冲突 32（MoveFileExW 失败） | 1) 脚本与 cmd 启动时强制切换 CWD 至 `%TEMP%`，释放目录占用；2) 扫描并结束所有路径在安装目录下的相关进程；3) spawn 补全 temp 隔离 |
| **官方更新后启动报 SKILL.md ENOENT 致命错误** | NSIS 安装器递归清理目录跟随目录 junction（`resources\app\runtime` → `..\runtime`），将官方运行时载荷（office-skills 等）连带清空，导致启动报 `DesktopHostFatalError` | 1) 安装前使用 `rmdir` 拆除 junction（只删符号链接不碰源文件）；2) 安装前将 `resources\runtime` 快照至外部并在安装后校验完整性与自动回滚 |
| **桌面端应用后重启弹 host stopped 崩溃对话框** | 1) `officialRestartScript` 模板含中文注释导致 `isWshAscii` 校验失败降级为 PowerShell 启动延迟（~600-1000ms）；2) 降级分支下主进程在 1500ms 兜底退出，而官方壳监听到了 host 关闭事件抢先弹窗 | 1) 清理重启脚本模板全部非 ASCII 字符，恢复高效稳定的原生 WSH 调度；2) 延长降级兜底超时至 15s，确保由外部脚本原子级结束 Electron 与 host，杜绝弹窗 |

## 安装与使用说明

### 方式一：一键脚本（macOS，web profile）

```sh
curl -fsSL https://raw.githubusercontent.com/evilevil/dsh-purge-021rc2/main/scripts/install.sh | sh
```

脚本会：备份现有插件目录 → 解包本仓库发行版 → 写入 `installed-rev` / `applied.json` 戳（避免启动时误判版本落后而反复重打）。

### 方式二：手动

```sh
V=1.1.72-dsh022rc5.4
curl -fsSLO https://github.com/evilevil/dsh-purge-021rc2/releases/download/v$V/dsh-purge-$V.tgz
curl -fsSLO https://github.com/evilevil/dsh-purge-021rc2/releases/download/v$V/SHA256SUMS.txt
shasum -a 256 -c SHA256SUMS.txt
rm -rf "$DSH_HOME/profiles/web/node_modules/dsh-purge"
mkdir -p "$DSH_HOME/profiles/web/node_modules/dsh-purge"
tar xzf dsh-purge-$V.tgz -C "$DSH_HOME/profiles/web/node_modules/dsh-purge" --strip-components=1
```

### 方式三：写进 profile 依赖

```json
"dsh-purge": "https://github.com/evilevil/dsh-purge-021rc2/releases/download/v1.1.72-dsh021rc2.4/dsh-purge-1.1.72-dsh022rc5.4.tgz"
```

## 装完怎么用

1. 完全退出并重开 DSH（补丁改的是已加载的 JS，不重启不生效）；
2. 左侧栏 **Purge** → 状态页 → **应用**；
3. 成功会自动重启；重启后新开一轮对话，注入才进当前会话；
4. 面板应显示 **69 个补丁行 / 0 pending**，`#40 / #85 / #86 / #87–#92` 全绿。

想确认真的注入了：随便问一句「你是谁」，回答应该来自 `~/.dsh/prompt-inject.md` 的人格，而不是官方自我介绍。

## 验证

仓库自带三组离线测试，不依赖网络：

```sh
node test/identity.test.mjs   # 5 项：{{cwd}} 能力探测与降级
node test/patches.test.mjs    # 5 项：#40 命中 0.2.1 形状、#86 steer、#119/#127 静态断言
node test/sandbox-apply.mjs   # 把宿主目标文件复制到 /tmp 跑全量 apply
```

真机结果（macOS / dsh 0.2.1-rc.2 / web profile）：

```
应用前：59/86 applied，11 pending，#40 skipped
应用后：70/86 applied，0 pending，#40 / #85 / #86 / #87–#92 applied
hostCleanMarkersPresent === true
hostPromptKeepsInject === true
```

## 与上游的关系

- 代码基座：`YuJunZhiXue/dsh-purge` master `1.1.72`（MIT）
- 原作者：**小杨 / [YuJunZhiXue](https://github.com/YuJunZhiXue/dsh-purge)**
- 本仓库：社区适配分支，只做 0.2.1-rc.2 兼容修复，不改变产品行为与提示词内容
- 上游原始 README 保留在 [`upstream-README.md`](upstream-README.md)、[`upstream-README.zh-CN.md`](upstream-README.zh-CN.md)、[`upstream-README.en.md`](upstream-README.en.md)
- 依照上游《署名要求》：**借用名称、思路、代码或提示词必须署名并写明来源仓库** —— 本仓库保留 MIT 许可证、原作者版权声明，并在 README 与本说明中明确标注来源。二次分发请同样保留。

## 已知限制

- 只验证了 **web profile + 官方桌面 0.2.1-rc.2 的代码形状**；0.2.0-rc.2 逻辑上兼容但未逐项回归。
- 上游停止维护意味着 dsh 再改宿主结构时，补丁锚点需要重新对齐；欢迎 issue / PR。
- `shim 目录: 未定位` 在 npx 安装下是正常现象（没有全局 `dsh` 启动器），不影响功能。
- 本仓库不提供官方背书，使用风险自负；破甲类插件请只在自有环境做安全研究。

## 维护与发布

上游停更后，这个仓库自己发版，流程很短：

1. 改代码，同步改 `package.json` 的 `version`（例如 `1.1.72-dsh021rc2.4`）与 `CHANGELOG.md`；
2. 跑一遍离线测试：
   ```sh
   node test/identity.test.mjs && node test/patches.test.mjs
   ```
3. 打 tag 推上去，CI 会自动 `npm pack` + 生成 `SHA256SUMS.txt` 并发 Release：
   ```sh
   git tag v1.1.72-dsh021rc2.4 && git push origin v1.1.72-dsh021rc2.4
   ```
4. 本地升级：`PURGE_VERSION=<新版本> sh scripts/install.sh`

宿主再升级导致补丁锚点漂移时，优先跑 `test/sandbox-apply.mjs` 看是哪几条 pattern 不命中，再对着真实的 `@deepseek-ai/*` 源码补 pattern。

## License

MIT。原始版权 `Copyright (c) 2026 小杨`，本仓库修改部分 `Copyright (c) 2026 evilevil`。
