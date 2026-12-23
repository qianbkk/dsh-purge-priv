#!/usr/bin/env node
/**
 * 宿主体检（注入模式）。
 *
 * 注入模式不写宿主文件，所以这里检查的不是「补丁有没有失配」，而是
 * 「注入链路的每一环是不是都活着」：
 *   1. 主目录能不能定位；
 *   2. 注入正文（prompt-inject.md / 内置加密默认）有没有内容；
 *   3. 开关存储能不能读；
 *   4. 规则集状态；
 *   5. 插件自己有没有被装进 profile（路径能解析、入口文件在）。
 *
 * 注入是「静默失效」的：宿主升级后最常见的情况是插件还装着、但注入没生效。
 * 升级完先跑这个脚本，比等模型开始拒答再翻日志快得多。
 *
 * 用法：
 *   node scripts/check-host.mjs            # 人读输出
 *   node scripts/check-host.mjs --json     # 机器可读
 *
 * 退出码：0 = 全绿；1 = 有问题（看输出里的 ✗）。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const core = await import(pathToFileURL(path.join(root, "lib", "inject", "env.js")).href);
const rules = await import(pathToFileURL(path.join(root, "lib", "rules.js")).href);
const settingsMod = await import(pathToFileURL(path.join(root, "lib", "settings.js")).href);
const modeMod = await import(pathToFileURL(path.join(root, "lib", "mode.js")).href);

const JSON_OUT = process.argv.includes("--json");
const results = [];

function ok(name, detail = "") {
  results.push({ level: "ok", name, detail });
}
function bad(name, detail = "") {
  results.push({ level: "bad", name, detail });
}
function warn(name, detail = "") {
  results.push({ level: "warn", name, detail });
}

// ── 1. 主目录 ────────────────────────────────────────────────────────────
const home = core.findDshHome();
if (!home) {
  bad("定位主目录", "DSH_HOME 没能定位");
} else if (!fs.existsSync(home)) {
  bad("定位主目录", `${home}（目录不存在）`);
} else {
  ok("定位主目录", home);
}

// ── 2. 模式 ──────────────────────────────────────────────────────────────
const mode = modeMod.currentMode();
const info = modeMod.modeInfo(mode);
if (modeMod.modeTouchesHost(mode)) {
  bad("模式", `${info.title} 会写宿主文件 —— 注入模式不该出现这个`);
} else {
  ok("模式", `${info.title}（${mode}）· 不写宿主文件`);
}

// ── 3. 注入正文 ──────────────────────────────────────────────────────────
if (home) {
  const disk = core.readPromptInjectFileSync(home);
  const bundled = core.defaultOverrideText();
  const resolved = rules.resolveInjectText(home);
  if (!resolved.text) {
    bad("注入正文", "prompt-inject.md 与内置默认都是空的");
  } else {
    const fromDisk = core.normalizeOverride(disk);
    ok("注入正文", `${resolved.text.length} 字（来源 ${resolved.source}${fromDisk ? " / 磁盘文件" : " / 内置默认"}）`);
  }
  if (!core.normalizeOverride(bundled)) {
    warn("内置默认", "加密槽是空的（正常：默认正文在 profile 安装副本里）");
  }
}

// ── 4. 开关存储 ──────────────────────────────────────────────────────────
if (home) {
  const settings = settingsMod.readSettings(home);
  if (!settings.exists) {
    warn("开关存储", `${settings.path}（还没写过，用默认值）`);
  } else {
    const values = settingsMod.currentSettings(home, settingsMod.SETTINGS_DEFAULTS);
    ok("开关存储", `${settings.path}（enabled=${values.enabled} stripMnemon=${values.stripMnemon} capabilityProtocol=${values.capabilityProtocol}）`);
  }
}

// ── 5. 规则集 ────────────────────────────────────────────────────────────
if (home) {
  try {
    const st = await rules.rulesStatus(home);
    ok("规则集", `${st.rules.length} 条${st.active ? `，当前 ${st.active}` : "，无激活"}`);
  } catch (e) {
    warn("规则集", String(e && e.message ? e.message : e));
  }
}

// ── 6. 插件是否装进 profile ──────────────────────────────────────────────
const entry = path.join(root, "lib", "index.js");
if (!fs.existsSync(entry)) {
  bad("插件入口", `${entry} 不存在`);
} else {
  ok("插件入口", entry);
}
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  ok("插件版本", pkg.version);
} catch (e) {
  warn("插件版本", String(e && e.message ? e.message : e));
}

function emit() {
  if (JSON_OUT) {
    process.stdout.write(`${JSON.stringify({ results }, null, 2)}\n`);
    return;
  }
  const mark = { ok: "✓", bad: "✗", warn: "!" };
  for (const row of results) {
    console.log(`${mark[row.level]} ${row.name}${row.detail ? ": " + row.detail : ""}`);
  }
  const badCount = results.filter((r) => r.level === "bad").length;
  console.log("");
  console.log(badCount === 0 ? "全绿 / all green" : `${badCount} 项有问题 / problems`);
}

emit();
process.exit(results.some((r) => r.level === "bad") ? 1 : 0);
