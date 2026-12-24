#!/usr/bin/env node
//
// dsh-purge 命令行（注入模式）。
//
// 只做与注入有关的动作：看状态、读开关、打开注入正文。
// 不再提供 --apply / --revert / --uninstall —— 注入模式不写宿主文件，
// 没有补丁可应用可还原（完整版在 full/0.2.2-rc.5 分支）。

import * as core from "../lib/inject/env.js";
import * as rules from "../lib/rules.js";
import { currentSettings, readSettings, SETTINGS_DEFAULTS, SETTINGS_KEYS } from "../lib/settings.js";
import { currentMode, modeInfo, modeTouchesHost } from "../lib/mode.js";
import { detectSurface } from "../lib/surface.js";
import { PRESET_ID, PRESET_NAME, readPresetState } from "../lib/preset.js";

const args = process.argv.slice(2);

function printStatus() {
  const home = core.findDshHome();
  const settings = currentSettings(home, SETTINGS_DEFAULTS);
  const mode = currentMode();
  const info = modeInfo(mode);
  const out = [];
  out.push("dsh-purge 状态 / Status");
  out.push(`  模式 / mode      ${info.title}（${mode}）`);
  out.push(`  写宿主文件       ${modeTouchesHost(mode) ? "是 / yes" : "否 / no"}`);
  out.push(`  宿主 / surface   ${detectSurface()}`);
  out.push(`  DSH_HOME         ${home || "(未定位)"}`);
  out.push(`  注入文件         ${core.findOverrideFile(home)}`);
  out.push(`  开关存储         ${readSettings(home).path}`);
  out.push("");
  out.push("  开关 / switches");
  for (const key of SETTINGS_KEYS) {
    out.push(`    ${key.padEnd(20)} ${settings[key] ? "开 / on" : "关 / off"}`);
  }
  const inject = rules.resolveInjectText(home);
  out.push("");
  out.push(`  注入来源         ${inject.source}（${inject.text ? `${inject.text.length} 字` : "空 / empty"}）`);
  // 预设注册状态由宿主进程写在这里，CLI 只是读它。
  const preset = readPresetState(home);
  out.push("");
  out.push(`  预设             ${PRESET_NAME}（id=${PRESET_ID}）`);
  out.push(
    preset
      ? (preset.registered
        ? `  预设注册        已注册（${preset.rows} 行工具栈）`
        : `  预设注册        失败：${preset.error || "未知"}`)
      : "  预设注册        未注册（宿主还没写状态，或插件没装）",
  );
  out.push(
    settings.enabled === false
      ? "  破甲范围         无（总开关关闭，预设已从宿主列表撤掉）"
      : settings.presetMode === false
        ? "  破甲范围         全部会话（presetMode 关）"
        : (preset && preset.registered
          ? `  破甲范围         仅「${PRESET_NAME}」预设的会话`
          : "  破甲范围         全部会话（预设未注册，暂回退全量）"),
  );
  return out.join("\n");
}

async function main() {
  const mode = args.find((a) => ["--status", "--edit", "--help"].includes(a));
  const home = core.findDshHome();

  if (mode === "--help" || args.includes("-h")) {
    console.log(`dsh-purge 用法:
  dsh-purge --status     显示状态（模式 / 开关 / 注入文件）
  dsh-purge --edit       用系统编辑器打开注入文件 prompt-inject.md
  dsh-purge --help       帮助`);
    return;
  }

  console.log(printStatus());
  console.log("");

  if (mode === "--edit") {
    let r = core.editOverride(home);
    if (!r.ok && r.needCreate) {
      await core.installOverride(home, true);
      console.log(`  ✓ 已创建默认注入文件：${core.findOverrideFile(home)}`);
      r = core.editOverride(home);
    } else {
      console.log(`  → 已打开 ${r.editor} 编辑注入文件：${r.path}`);
    }
    console.log("  编辑完成后新会话生效。");
  }
}

main().catch((e) => {
  console.error("[dsh-purge] error:", e);
  process.exit(1);
});
