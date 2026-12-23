// dsh-purge 的「模式」定义。
//
// 这一版主分支只保留**注入模式**：不改宿主任何文件，只把提示词内容注入
// system 提示词。完整版（宿主补丁 + 演练台）在 full/0.2.2-rc.5 分支。
//
// 为什么要有模式概念：
//   宿主补丁的能力最强，但它**写宿主文件**——宿主一升级，补丁就失配，
//   要重新校准锚点。而注入走的是宿主插件 API（ctx.systemPrompt.section），
//   跨版本稳定得多。所以「要破甲」和「要松绑」应该是两种可切换的档位，
//   而不是绑死在一起。
//
// 模式一览：
//   inject-only —— 主分支默认。只注入提示词，不碰宿主文件。跨宿主版本稳定。
//   full        —— full 分支。注入 + 宿主补丁（87 条），只在特定宿主版本上校准过。

/** 模式 id。 */
export const MODE_INJECT_ONLY = "inject-only";
export const MODE_FULL = "full";

/** 当前仓库提供的模式。主分支只提供 inject-only。 */
export const AVAILABLE_MODES = Object.freeze([MODE_INJECT_ONLY]);

/** 模式说明，给设置页和状态面板显示。 */
export const MODE_INFO = Object.freeze({
  [MODE_INJECT_ONLY]: {
    id: MODE_INJECT_ONLY,
    title: "注入模式",
    summary: "只向 system 提示词注入内容，不修改宿主任何文件。宿主升级后依然可用。",
    touchesHost: false,
  },
  [MODE_FULL]: {
    id: MODE_FULL,
    title: "完整模式",
    summary: "注入 + 宿主补丁（审批/沙箱/身份/工具集等）。能力更强，但需要按宿主版本校准补丁锚点。",
    touchesHost: true,
  },
});

/** 本仓库（主分支）能提供的模式。 */
export function currentMode() {
  return MODE_INJECT_ONLY;
}

/** 这个模式是否会写宿主文件。注入模式永远为 false —— 这是它跨版本存活的前提。 */
export function modeTouchesHost(mode = currentMode()) {
  return MODE_INFO[mode]?.touchesHost === true;
}

/** 模式说明（未知模式按注入模式兜底）。 */
export function modeInfo(mode = currentMode()) {
  return MODE_INFO[mode] || MODE_INFO[MODE_INJECT_ONLY];
}
