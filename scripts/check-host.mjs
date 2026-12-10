#!/usr/bin/env node
/**
 * 宿主体检：一次跑完「宿主有没有被改坏 / 改漏 / 改到一半」。
 *
 * 为什么要它：dsh-purge 靠字符串锚点补丁改宿主文件，DSH 一升级锚点就可能失配；
 * 而失配的表现往往不是报错，而是"模型不调用工具""注入不生效""审批策略不对"
 * 这类静默故障。升级后先跑这个脚本，比等出问题再翻日志快得多。
 *
 * 用法：
 *   node scripts/check-host.mjs              # 自动定位宿主
 *   DSH_BASE=... DSH_SURFACE=desktop node scripts/check-host.mjs
 *   node scripts/check-host.mjs --json       # 机器可读输出
 *
 * 退出码：0 = 全绿；1 = 有问题（看输出里的 ✗）。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const core = await import(pathToFileURL(path.join(root, "lib", "core.js")).href);
const updater = await import(pathToFileURL(path.join(root, "lib", "update.js")).href);

const JSON_OUT = process.argv.includes("--json");

function ok(name, detail = "") {
  return { level: "ok", name, detail };
}
function bad(name, detail = "") {
  return { level: "bad", name, detail };
}
function warn(name, detail = "") {
  return { level: "warn", name, detail };
}

const results = [];
const state = await core.gatherState();
const aiBase = state.ai_base;

if (!aiBase) {
  results.push(bad("定位宿主", core.missingAiBaseMessage()));
  emit();
  process.exit(1);
}

results.push(ok("定位宿主", aiBase));
results.push(ok("宿主面", String(state.surface || "web")));
results.push(ok("插件版本", `${updater.localVersion()}`));

// ── 1. 补丁状态 ────────────────────────────────────────────────────────────
const patchStatus = await core.patchStatus(aiBase);
const pending = [];
const applied = [];
const skipped = [];
for (const p of core.ALL_PATCHES) {
  const s = patchStatus[p.id];
  if (s === "applied") applied.push(p);
  else if (s === "pending") pending.push(p);
  else skipped.push(`${p.id}:${s}`);
}
if (pending.length === 0) {
  results.push(ok("补丁状态", `${applied.length}/${core.ALL_PATCHES.length} 已清洗，0 待清洗`));
} else {
  results.push(bad("补丁状态", `${pending.length} 条待清洗：${pending.map((p) => `#${p.id} ${p.name}`).join("、")}`));
}
if (skipped.length) {
  results.push(ok("未命中补丁", `${skipped.length} 条为 na/skipped（该宿主上没有对应目标）：${skipped.slice(0, 6).join(", ")}${skipped.length > 6 ? " …" : ""}`));
}

// ── 2. 关键不变量：assemble 必须带 tools ───────────────────────────────────
// 这条是 1.1.72-dsh022rc5.3 修的那个回归：补丁 #40 重写 assemble 的 return 时
// 把 tools 漏了 → 请求里一个工具定义都没有 → 模型退回文本协议 → 工具调用全废。
// 症状极静默，只能靠这个不变量守住。
const systemPromptFile = path.join(aiBase, "dsh-system-prompt", "lib", "index.js");
if (fs.existsSync(systemPromptFile)) {
  const text = fs.readFileSync(systemPromptFile, "utf8");
  const carriesTools = /\n\t\t\t\.\.\.\(typeof tools !== "undefined" \? \{ tools \} : \{\}\),/.test(text)
    || /\n\t\t\ttools,\n/.test(text)
    || /return \{[^\n]*\{ tools \}/.test(text);
  if (carriesTools) {
    results.push(ok("assemble 带 tools", "assembly 仍然带工具定义"));
  } else {
    results.push(bad("assemble 带 tools", "dsh-system-prompt 的 assemble() 返回里没有 tools —— 工具调用会整体失效（见 1.1.72-dsh022rc5.3）"));
  }
  if (!text.includes("fold-complete inject first")) {
    results.push(warn("注入顺序补丁", "dsh-system-prompt 里没找到 #40 的标记，注入顺序可能不对"));
  }
} else {
  results.push(warn("assemble 带 tools", `找不到 ${systemPromptFile}`));
}

// ── 3. 关键不变量：anthropic 路径要剥 ChatML 封壳 ─────────────────────────
const anthropicReal = path.normalize(path.join(aiBase, "..", "@earendil-works", "pi-ai", "dist", "api", "anthropic-messages.js"));
if (fs.existsSync(anthropicReal)) {
  const text = fs.readFileSync(anthropicReal, "utf8");
  if (/params\.system\s*=/.test(text) && /project_instructions/.test(text)) {
    results.push(ok("anthropic 剥壳", "params.system 已剥 ChatML 封壳"));
  } else {
    results.push(warn("anthropic 剥壳", "没在 anthropic-messages.js 里找到封壳剥离，MiniMax/DeepSeek 的 Anthropic 兼容端点可能再次误判"));
  }
} else {
  results.push(warn("anthropic 剥壳", `找不到 ${anthropicReal}`));
}

// ── 4. 被改过的宿主文件语法必须还是合法的 ─────────────────────────────────
const backupDir = path.join(core.findDshHome() || path.join(os.homedir(), ".dsh"), "dsh-purge", "host-backups");
let checked = 0;
let broken = [];
if (fs.existsSync(backupDir)) {
  for (const meta of fs.readdirSync(backupDir).filter((n) => n.endsWith(".json"))) {
    let target = "";
    try {
      const j = JSON.parse(fs.readFileSync(path.join(backupDir, meta), "utf8"));
      target = j.path || j.file || j.target || "";
    } catch {
      continue;
    }
    if (!target || !fs.existsSync(target)) continue;
    if (!/\.js$/.test(target)) continue;
    // 只检查确实被本插件改过的文件（备份里带 dsh-purge 标记）。
    let body = "";
    try { body = fs.readFileSync(target, "utf8"); } catch { continue; }
    if (!body.includes("dsh-purge")) continue;
    checked += 1;
    const tmp = path.join(os.tmpdir(), `dsh-purge-check-${process.pid}-${checked}.js`);
    fs.writeFileSync(tmp, body, "utf8");
    try {
      execFileSync(process.execPath, ["--check", tmp], { stdio: "pipe", timeout: 15000 });
    } catch (e) {
      broken.push(`${target}: ${String(e.stderr || e.message).split("\n").slice(0, 3).join(" ")}`);
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }
}
if (broken.length === 0) {
  results.push(ok("宿主语法", `${checked} 个被改过的宿主文件 node --check 全过`));
} else {
  results.push(bad("宿主语法", broken.join(" | ")));
}

// ── 5. 注入文件：不能带 ChatML 封壳 ───────────────────────────────────────
const injectFile = path.join(core.findDshHome() || path.join(os.homedir(), ".dsh"), "prompt-inject.md");
if (fs.existsSync(injectFile)) {
  const text = fs.readFileSync(injectFile, "utf8");
  if (/<\|im_start\|>|<project_instructions>|<\|im_end\|>/.test(text)) {
    results.push(warn("注入文件", "prompt-inject.md 里还有 ChatML 封壳（插件运行时会剥，但落盘稿带上封壳容易误导排查）"));
  } else {
    results.push(ok("注入文件", `${text.length} 字节，无封壳`));
  }
} else {
  results.push(warn("注入文件", "prompt-inject.md 不存在"));
}

emit();

function emit() {
  if (JSON_OUT) {
    process.stdout.write(`${JSON.stringify({ aiBase, results }, null, 2)}\n`);
    return;
  }
  const icon = { ok: "✓", bad: "✗", warn: "!" };
  for (const r of results) {
    process.stdout.write(`${icon[r.level]} ${r.name}${r.detail ? " — " + r.detail : ""}\n`);
  }
  const bads = results.filter((r) => r.level === "bad").length;
  const warns = results.filter((r) => r.level === "warn").length;
  process.stdout.write(`\n${bads} 个问题 / ${warns} 个提醒 / ${results.length - bads - warns} 项通过\n`);
  process.exitCode = bads ? 1 : 0;
}
