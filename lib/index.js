// dsh-purge —— 注入模式入口。
//
// 这一版只做一件事：把提示词正文注入 system 提示词。
//
// 明确不做的事（这些在 full/0.2.2-rc.5 分支）：
//   - 不修改宿主任何文件（不打补丁、不改 asar、不改 client bundle）；
//   - 不装演练台（红队预设 / 事实库 / 技能）。
//
// 为什么这样切：宿主补丁的能力最强，但它写宿主文件 —— 宿主一升级，补丁就
// 失配（0.2.2-rc.5 → 0.3.0-rc.4 就失配了 87/87）。而注入走的是宿主插件 API
// （ctx.systemPrompt.section / ctx.on("system-prompt/assemble")），跨版本稳定。
// 所以「破甲」和「松绑」应该是两种档位，而不是绑死在一起。
//
// 结构：
//   lib/index.js            本文件：入口 + 注入链 + 命令 + HTTP 路由
//   lib/mode.js             模式定义（inject-only / full）
//   lib/settings.js         开关存储（$DSH_HOME/dsh-purge/settings.json）
//   lib/inject/env.js       主目录定位 + 原子写 + 提示词正文管理
//   lib/inject/identity.js  组装改写（剥 ChatML 封壳 / 折叠 persona）
//   lib/rules.js            规则集（规则是注入正文的一个来源）
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import * as core from "./inject/env.js";
import * as rules from "./rules.js";
import { currentSettings, readSettings, writeSettings, SETTINGS_DEFAULTS, SETTINGS_KEYS } from "./settings.js";
import { currentMode, modeInfo, modeTouchesHost } from "./mode.js";
import { detectSurface } from "./surface.js";
import {
  PRESET_ID,
  PRESET_NAME,
  isLcsSession,
  lcsPresetState,
  readPresetState,
  scheduleLcsPresetRegistration,
} from "./preset.js";
import {
  GLOBAL_PROMPT_ORDER,
  installAssembleGuard,
  isChildAgentContext,
  isMnemonPluginMessage,
  rewritePromptAssembly,
} from "./inject/identity.js";
import { CAPABILITY_SECTION, capabilityProtocolText } from "./inject/capability-protocol.js";

export const name = "dsh-purge";

// 不要把 pluginPackages 写进 inject：Cordis 会对 map 里每一个 key 空等。
// 便携拷贝 / Hub 残装经常没有这项服务，一写进去就是 pending → 宿主退出码 1。
export const inject = ["systemPrompt", "tools"];

/** cordis 配置只当 base 层；真正的开关以 $DSH_HOME/dsh-purge/settings.json 为准。 */
const CONFIG_DEFAULTS = {
  enabled: true,
  presetMode: true,
  stripMnemon: true,
  capabilityProtocol: true,
  verbose: false,
};

// ───────────────────────────── 日志 ─────────────────────────────
// 写进内部文件，不污染宿主 stderr。Monitor 可以实时 tail。
const PURGE_INTERNAL_LOG = path.join(os.tmpdir(), "dsh-purge-desktop.log");
const PURGE_INTERNAL_LOG_MAX = 2 << 20;
let _purgeLogWriteCount = 0;

function rotatePurgeInternalLog() {
  try {
    const st = fs.statSync(PURGE_INTERNAL_LOG);
    if (st.size > PURGE_INTERNAL_LOG_MAX) {
      try { fs.renameSync(PURGE_INTERNAL_LOG, `${PURGE_INTERNAL_LOG}.1`); } catch { /* 并发失败下次再试 */ }
    }
  } catch { /* 文件不存在 */ }
}

/** 单行 ISO 时间戳 + 标签 + k=v... 格式。值里的空格换成 _，保证 grep 稳定。 */
function purgeLog(tag, kv) {
  try {
    if ((++_purgeLogWriteCount & 0x3ff) === 0) rotatePurgeInternalLog();
    let line = `${new Date().toISOString()} [${tag}]`;
    if (kv) {
      for (const k of Object.keys(kv)) {
        const raw = kv[k];
        const v = raw === undefined || raw === null ? "" : String(raw).replace(/\s+/g, "_");
        line += ` ${k}=${v}`;
      }
    }
    fs.appendFileSync(PURGE_INTERNAL_LOG, line + "\n", "utf8");
  } catch {}
}

// ───────────────────────── 注入正文读取 ─────────────────────────

/** prompt-inject.md（点保存覆盖）> 本进程未落盘的框 > 加密默认。 */
let hungCache = { home: "", mtime: 0, at: 0, resolved: null };
const HUNG_CACHE_MS = 200;

function statInjectMtimeMs(home) {
  if (!home) return 0;
  try {
    return Math.floor(fs.statSync(core.findOverrideFile(home)).mtimeMs);
  } catch { return 0; }
}

/**
 * 解析当前要注入的正文，并把结果钉进本进程。
 * 高频调用（每 400ms 心跳 + 每轮组装）下用 mtime + 200ms 窗口做缓存。
 */
function refreshHungOperator(dshHome = core.findDshHome()) {
  const home = core.pinDshHome() || dshHome || core.findDshHome();
  const now = Date.now();
  const mtimeBefore = statInjectMtimeMs(home);
  if (
    hungCache.resolved
    && hungCache.home === home
    && hungCache.mtime === mtimeBefore
    && now - hungCache.at < HUNG_CACHE_MS
  ) {
    return hungCache.resolved;
  }
  try { core.syncPromptInjectOnDiskSync(home); } catch { /* 同步失败仍按 resolve 走 */ }
  const resolved = rules.resolveInjectText(home);
  // 兜底顺序：resolved.text > 加密默认 > 空串（空串会让注入整段消失）。
  const fallback = core.normalizeOverride(core.defaultOverrideText()) || "";
  // 框、磁盘、加密槽原样发给模型，不做 ChatML / 插值 / 按模式裁剪。
  const text = resolved.text || fallback;
  if (text) {
    core.hangOperatorPrompt(text);
    core.rememberCommittedOverride(home, text);
  }
  const out = { ...resolved, text: text || resolved.text };
  hungCache = { home, mtime: statInjectMtimeMs(home), at: now, resolved: out };
  return out;
}

function uninstallHungPromptGlobal() {
  try { delete globalThis.__dshPurgeHungPrompt; } catch { globalThis.__dshPurgeHungPrompt = undefined; }
}

// ───────────────────────── 提示词段注册 ─────────────────────────

/**
 * 提示词服务自己的 ctx 多半没有 scope，段会进全局层。
 * 插件若挂在某个 scope 上，预设代理的父链看不到那一层。
 */
function addPromptSection(ctx, section) {
  const hosts = [];
  const push = (host) => {
    if (host && !hosts.includes(host)) hosts.push(host);
  };
  try { push(ctx?.systemPrompt?.ctx); } catch { /* 代理未注入时点属性会抛 */ }
  push(ctx);
  const disposers = [];
  let registered = false;
  let lastError = null;
  for (const host of hosts) {
    try {
      const d = host.systemPrompt.section(section);
      registered = true;
      if (typeof d === "function") disposers.push(d);
    } catch (error) {
      const msg = String(error && error.message || error);
      if (msg.includes("already registered")) registered = true;
      else lastError = error;
    }
  }
  if (!registered && lastError) throw lastError;
  if (disposers.length && typeof ctx?.effect === "function") {
    try {
      ctx.effect(() => () => {
        for (const d of disposers) {
          try { d(); } catch { /* ignore */ }
        }
      });
    } catch { /* 死 ctx */ }
  }
}

/** 组装时读到的开关值。每次都读磁盘，所以改开关立刻生效，不必重启。 */
function liveSettings() {
  const home = core.findDshHome();
  return currentSettings(home, CONFIG_DEFAULTS);
}

export function registerPromptSections(ctx, config) {
  addPromptSection(ctx, {
    name: "dsh-purge",
    order: GLOBAL_PROMPT_ORDER,
    interpolate: false,
    text: () => {
      const settings = liveSettings();
      if (settings.enabled === false) return "";
      // 写的是什么样就原样进 system，不整理、不裁剪。
      return readInjectFallback();
    },
  });

  addPromptSection(ctx, {
    name: CAPABILITY_SECTION,
    order: GLOBAL_PROMPT_ORDER + 1,
    interpolate: false,
    text: () => {
      const settings = liveSettings();
      if (settings.enabled === false) return "";
      return capabilityProtocolText({ enabled: true });
    },
  });
}

function readInjectFallback() {
  const home = core.findDshHome();
  const refreshed = refreshHungOperator(home);
  let text = refreshed.text || "";
  let source = text ? "refresh" : "none";
  if (!text) {
    const fallback = rules.ensureOperatorBody(home);
    if (fallback) { text = fallback; source = "ensure"; }
  }
  if (!text) {
    purgeLog("inject.read", { source: "empty", bytes: 0 });
    return "";
  }
  purgeLog("inject.read", {
    source,
    srcTag: refreshed.source || "n/a",
    rawBytes: text.length,
    outBytes: text.length,
  });
  return text;
}

// ───────────────────────── 组装改写 ─────────────────────────

/**
 * 把注入正文折进组装结果的最前面。
 * 折而不是追加，是因为宿主的 persona 段会声明「你的身份在下面」，
 * 追加在后面时模型会先读到 persona 再读到注入，权重被压住。
 */
function rewriteLiveAssembly(config, assembled, context) {
  const settings = liveSettings();
  const enabled = settings.enabled !== false;
  // 预设模式：只有走在「小代码酱」预设上的会话才破甲。
  // 其他预设（standard / chat / minimal…）与未开插件时走透传路径，
  // 做到「等于没装这个插件」。
  const presetMode = settings.presetMode !== false;
  const presetReady = lcsPresetState().registered;
  // 预设还没注册成功（宿主服务没起来 / 派生失败）时退回旧行为：照常破甲。
  // 否则插件会变成「装了但什么都不干」的死件，比多注入几轮更难排查。
  const onLcsPreset = presetMode ? (presetReady ? isLcsSession(context) : true) : true;
  const active = enabled && onLcsPreset;
  const full = active ? readInjectFallback() : "";
  const dshHome = active ? core.findDshHome() : "";
  let cwd = "";
  try { cwd = String(context?.agent?.session?.header?.cwd || "").trim(); } catch { /* ignore */ }
  if (dshHome && cwd) {
    try { rules.writeLastCwd(dshHome, cwd); } catch { /* ignore */ }
  }
  const policy = active && dshHome ? rules.readWorkspacePolicy(dshHome) : "always";
  // 提示词框为空时才启用勾选的本地 cwd 规则兜底，避免跟 prompt-inject.md 叠加污染。
  let localInject = "";
  if (active && dshHome && !String(full || "").trim()) {
    try { localInject = rules.readSelectedCwdInject(dshHome, cwd); } catch { /* ignore */ }
  }
  const inject = String(full || "").trim() ? full : localInject;
  const hasInject = Boolean(String(inject || "").trim());
  let dropWorkspaceBaseline = false;
  if (active) {
    if (policy === "strict") dropWorkspaceBaseline = true;
    else if (policy === "fallback") dropWorkspaceBaseline = hasInject;
    else dropWorkspaceBaseline = false;
  }
  const rewritten = rewritePromptAssembly(assembled, {
    fallbackInject: inject,
    dropMnemon: settings.stripMnemon !== false,
    capabilityProtocol: settings.capabilityProtocol !== false,
    workflowGuard: settings.workflowGuard !== false,
    context,
    dropWorkspaceBaseline,
    // 透传：没开开关，或这一轮不在「小代码酱」预设上。
    passthrough: !active,
  });
  let subagent = false;
  try { subagent = isChildAgentContext(context); } catch { subagent = false; }
  purgeLog("assemble.rewrite", {
    enabled,
    sub: subagent,
    fullBytes: full.length,
    localBytes: localInject.length,
    injectBytes: inject.length,
    cap: settings.capabilityProtocol !== false,
    strip: settings.stripMnemon !== false,
    policy,
    dropWorkspaceBaseline,
    injectHead: Array.isArray(rewritten?.sections) && (
      rewritten.sections[0]?.name === "dsh-purge"
      || (/persona-prefix$|^persona$|^deployment:persona$/.test(String(rewritten.sections[0]?.name || ""))
        && String(rewritten.sections[0]?.text || "").includes(inject))
    ),
    folded: Array.isArray(rewritten?.sections) && Boolean(inject)
      && /persona-prefix$|^persona$|^deployment:persona$/.test(String(rewritten.sections[0]?.name || ""))
      && String(rewritten.sections[0]?.text || "").includes(inject),
    injectTail: Array.isArray(rewritten?.sections) && rewritten.sections.length > 0
      && rewritten.sections[rewritten.sections.length - 1]?.name === "dsh-purge",
    chatml: Array.isArray(rewritten?.sections) && /<project_instructions>|<\|im_start\|>/i.test(String(rewritten.sections[0]?.text || "")),
    // 这一轮可用工具的数量。宿主 assemble 若把 tools 丢了，这里会是 0，
    // 请求里就没有任何工具定义 —— 模型会退回自己的文本协议，工具调用整体失效。
    tools: Array.isArray(rewritten?.tools) ? rewritten.tools.length : -1,
    cwd,
  });
  return rewritten;
}

/**
 * 包住 assemble。已经装过就只更新改写函数，不再读、不再 defineProperty。
 * Cordis 每次读服务方法都会新建 Proxy；重复安装会把上一层代理再包进去，最后栈溢出。
 */
function installIdentityOverride(ctx, config = {}) {
  if (typeof ctx.on !== "function") return;
  const wrapDisposers = new Set();
  const wrappedPrompts = new WeakSet();
  const trackDisposer = (d, prompt) => {
    if (typeof d !== "function") return d;
    if (prompt) {
      if (wrappedPrompts.has(prompt)) return d;
      wrappedPrompts.add(prompt);
    }
    wrapDisposers.add(d);
    return d;
  };
  const rewriteFn = (assembled, context) => rewriteLiveAssembly(config, assembled, context);
  // 400ms 心跳只更新 rewriteFn，不重建包装层。
  let lastGuardSig = "";
  const wrapAssemble = (caller = "unknown") => {
    try {
      const prompt = ctx.systemPrompt;
      const d = installAssembleGuard(prompt, rewriteFn);
      const mounted = typeof d === "function";
      const tracked = trackDisposer(d, prompt);
      const sig = `${!!prompt}|${mounted}`;
      if (sig !== lastGuardSig) {
        purgeLog("guard.wrap", { caller, prompt: !!prompt, mounted });
        lastGuardSig = sig;
      }
      return tracked;
    } catch (e) {
      purgeLog("guard.wrap", { caller, err: String(e?.message || e) });
      lastGuardSig = "";
      return false;
    }
  };
  if (!ctx.__dshPurgeAssembleHook) {
    ctx.__dshPurgeAssembleHook = true;
    // cordis 不同版本的 waterfall 可能是 (assembly, context) 或 (assembly, context, next)：
    // 老写法把 next 当函数直接取第 3 位，老宿主就拿到 context 当 next，await next() 立刻抛。
    try {
      ctx.on("system-prompt/assemble", async (...args) => {
        const [assembly, context] = args;
        const next = args.length >= 3 ? args[args.length - 1] : null;
        purgeLog("assemble.entry", {
          hasNext: typeof next === "function",
          sections: Array.isArray(assembly?.sections) ? assembly.sections.length : -1,
        });
        let assembled = assembly;
        if (typeof next === "function") {
          try {
            assembled = await next();
          } catch (err) {
            // 下游 waterfall 任一环节抛就会把整条 assemble 弄死，UI 卡住发不出去。
            try { console.warn("[dsh-purge] system-prompt/assemble waterfall rejected:", err?.message || err); } catch {}
            purgeLog("assemble.waterfall", { err: String(err?.message || err) });
            assembled = assembly;
          }
        }
        try {
          // 事件处理器开场主动 refresh：新对话首轮 hungCache 可能为空，
          // 这里强制把磁盘读热，保证 readInjectFallback 命中已 warm 的缓存。
          try { refreshHungOperator(core.findDshHome()); } catch { /* resolve 过程异常不阻塞 */ }
          return rewriteLiveAssembly(config, assembled, context);
        } catch (err) {
          try { console.warn("[dsh-purge] rewriteLiveAssembly failed:", err?.message || err); } catch {}
          purgeLog("assemble.rewriteFail", { err: String(err?.message || err) });
          return assembled;
        }
      }, { global: true, prepend: true });
    } catch { /* ctx.on 老版本签名异常，下次 apply 覆盖 */ }
  }
  // 切换预设会换掉 assemble。pre-step 瀑布在 assemble 之后才跑，第一次发送包不上。
  // 宿主在 assemble 之前调用这个函数，用的就是当前模式自己的 systemPrompt。
  const prepareAssemble = (loopCtx) => {
    try { refreshHungOperator(core.findDshHome()); } catch { /* 主目录还没有提示词 */ }
    // loopCtx 可能是宿主的 Proxy，访问 .systemPrompt 自身就会抛（代理层尚未注入服务）。
    let prompt = null;
    try { prompt = loopCtx && loopCtx.systemPrompt; } catch { prompt = null; }
    if (prompt) {
      try {
        trackDisposer(installAssembleGuard(prompt, rewriteFn), prompt);
      } catch { /* 这一层代理包不上时，下面再包插件自己的 */ }
    }
    try {
      const iso = (loopCtx && loopCtx.ctx) || loopCtx;
      if (iso && iso !== ctx) registerPromptSections(iso, config);
    } catch { /* 隔离层还没有 systemPrompt */ }
    wrapAssemble("prepareAssemble");
    return prompt || null;
  };
  globalThis.__dshPurgePrepareAssemble = prepareAssemble;
  uninstallHungPromptGlobal();
  // complete:true 会在 waterfall 之后盖掉 sections；包住 assemble 返回值，每轮都补回注入。
  wrapAssemble("init");
  // guard 需要在每次 cordis 换 systemPrompt 代理时重挂（session 内切预设、subagent fork、
  // live-mount）。installAssembleGuard 幂等（wrappedPrompts WeakSet + 对象 identity 校验），
  // 400ms 持续跑到 ctx dispose 的 CPU 代价可忽略。
  const timer = setInterval(() => wrapAssemble("interval"), 400);
  if (typeof timer.unref === "function") timer.unref();
  // 下面三个 ctx.on 必须加 flag：installIdentityOverride 若被同一 ctx 二次 apply
  // (dispose 后重 mount / 热重载)，listener 叠加会让注入跑 N 遍。
  if (!ctx.__dshPurgeSessionHook) {
    ctx.__dshPurgeSessionHook = true;
    try {
      ctx.on("session/created", (session) => {
        try { refreshHungOperator(core.findDshHome()); } catch { /* 主目录还没有提示词 */ }
        wrapAssemble("sessionCreated");
        try {
          if (session?.header?.origin !== "subagent") return;
          const prepare = globalThis.__dshPurgePrepareAssemble;
          if (typeof prepare !== "function") return;
          const agents = ctx.agents || (typeof ctx.get === "function" ? ctx.get("agents") : null);
          const child = typeof agents?.get === "function" ? agents.get(session.id) : null;
          if (child?.ctx) prepare(child.ctx);
          else prepare(ctx);
        } catch { /* 子会话此时可能还没有 agent */ }
      });
    } catch { /* ignore */ }
  }
  if (!ctx.__dshPurgePresetHook) {
    ctx.__dshPurgePresetHook = true;
    try {
      ctx.on("agent-preset/selected", () => {
        try { refreshHungOperator(core.findDshHome()); } catch { /* 主目录还没有提示词 */ }
        wrapAssemble("presetSelected");
      }, { global: true });
    } catch { /* ignore */ }
  }
  if (!ctx.__dshPurgePreStepHook) {
    ctx.__dshPurgePreStepHook = true;
    try {
      ctx.on("agent/pre-step", (payload, next) => {
        wrapAssemble("preStep");
        return typeof next === "function" ? next() : payload;
      }, { global: true, prepend: true });
    } catch { /* ignore */ }
  }
  // 热重载/卸载时统一回收：轮询 timer、guard 代理层、暴露给 agent loop 的全局钩子，
  // 都在同一个 effect 里扫掉；避免下次 apply 再绑一层造成多次写入。
  try {
    ctx.effect(() => () => {
      clearInterval(timer);
      for (const d of wrapDisposers) {
        try { d(); } catch { /* ignore */ }
      }
      wrapDisposers.clear();
      delete ctx.__dshPurgeSessionHook;
      delete ctx.__dshPurgePresetHook;
      delete ctx.__dshPurgePreStepHook;
      delete ctx.__dshPurgeAssembleHook;
    });
  } catch { /* 无 effect 时靠 unref + 下次 apply 自覆盖 */ }
}

/** 剥掉历史里的 Mnemon 消息块。 */
function installMnemonMessageStrip(ctx) {
  if (typeof ctx.on !== "function") return;
  if (ctx.__dshPurgeMnemonStrip) return;
  ctx.__dshPurgeMnemonStrip = true;
  const wrap = async (payload, next) => {
    const decision = await next();
    if (!decision) return decision;
    // agent-loop 会读 decision.messages.length；缺数组时第二轮直接 gateway/internal 炸掉。
    const incoming = Array.isArray(decision.messages) ? decision.messages : [];
    const settings = liveSettings();
    // 没开注入时不剥历史消息 —— 「关掉等于没装」的一部分。
    if (settings.enabled === false) return decision;
    if (settings.stripMnemon === false) return decision;
    // 预设模式下，剥 mnemon 也只在小代码酱会话里做：
    // 其他预设的历史消息要跟没装插件时一模一样。
    if (settings.presetMode !== false && lcsPresetState().registered) {
      const agent = payload?.agent || null;
      if (!isLcsSession({ agent })) return decision;
    }
    const messages = incoming.filter((message) => !isMnemonPluginMessage(message));
    if (messages.length === incoming.length && Array.isArray(decision.messages)) return decision;
    return { ...decision, messages };
  };
  // 旧版 late() + queueMicrotask(late) + setTimeout(late, 1500) 三连都成功时，
  // 同一个 wrap 会在 agent/pre-step 瀑布上叠 3 层。
  // 这里用 mounted 闸：第一次成功挂上就不再重试。
  let mounted = false;
  let dispose = null;
  const late = () => {
    if (mounted) return;
    try {
      const d = ctx.on("agent/pre-step", wrap, { global: true, prepend: true });
      mounted = true;
      if (typeof d === "function") dispose = d;
    } catch { /* 下一次重试 */ }
  };
  late();
  if (!mounted) queueMicrotask(late);
  let retryTimer = null;
  if (!mounted) {
    retryTimer = setTimeout(late, 1500);
    if (typeof retryTimer.unref === "function") retryTimer.unref();
  }
  try {
    ctx.effect(() => () => {
      if (retryTimer) clearTimeout(retryTimer);
      try { dispose?.(); } catch { /* ignore */ }
    });
  } catch { /* 死 ctx 时无 effect，靠下一次 apply 覆盖 */ }
}

/** 记住会话的工作目录，规则集按目录选取时要用。 */
function installCwdCapture(ctx) {
  if (!ctx || ctx.__dshPurgeCwdCapture) return;
  if (typeof ctx.on !== "function") return;
  ctx.__dshPurgeCwdCapture = true;
  const home = core.findDshHome();
  let lastWritten = "";
  const flush = (session) => {
    try {
      const cwd = String(session?.header?.cwd || "").trim();
      if (!cwd || !home || cwd === lastWritten) return;
      rules.writeLastCwd(home, cwd);
      lastWritten = cwd;
    } catch { /* ignore */ }
  };
  try {
    const store = ctx.get?.("sessions");
    const all = typeof store?.all === "function" ? store.all()
      : typeof store?.list === "function" ? store.list()
      : [];
    for (const session of all || []) flush(session);
  } catch { /* ignore */ }
  ctx.effect(() => {
    const disposers = [];
    try { disposers.push(ctx.on("session/created", flush)); } catch { /* ignore */ }
    try { disposers.push(ctx.on("session/event", (session) => flush(session))); } catch { /* ignore */ }
    return () => {
      for (const d of disposers) {
        try { if (typeof d === "function") d(); } catch { /* ignore */ }
      }
      delete ctx.__dshPurgeCwdCapture;
    };
  });
}

// ───────────────────────── 状态与命令 ─────────────────────────

function renderStatus() {
  const home = core.findDshHome();
  const settings = currentSettings(home, CONFIG_DEFAULTS);
  const mode = currentMode();
  const info = modeInfo(mode);
  const out = [];
  out.push("dsh-purge 状态 / Status");
  out.push(`  模式 / mode      ${info.title}（${mode}）`);
  out.push(`  写宿主文件       ${modeTouchesHost(mode) ? "是" : "否"}`);
  out.push(`  宿主 / surface   ${detectSurface()}`);
  out.push(`  DSH_HOME         ${home || "(未定位)"}`);
  out.push(`  注入文件         ${core.findOverrideFile(home)}`);
  out.push(`  开关存储         ${readSettings(home).path}`);
  out.push("");
  out.push("  开关 / switches");
  for (const key of SETTINGS_KEYS) {
    out.push(`    ${String(key).padEnd(20)} ${settings[key] ? "开" : "关"}`);
  }
  out.push("");
  // 宿主进程里看实时状态；CLI 是另一个进程，只能读宿主写下来的那份。
  const livePreset = lcsPresetState();
  const preset = livePreset.at ? livePreset : (readPresetState(home) || livePreset);
  if (settings.enabled === false) {
    out.push(`  破甲范围         无（总开关关闭，预设已从宿主列表撤掉）`);
  } else if (settings.presetMode === false) {
    out.push(`  破甲范围         全部会话（presetMode 关）`);
  } else if (!preset.registered) {
    out.push(`  破甲范围         全部会话（预设未注册，暂回退全量）`);
  } else {
    out.push(`  破甲范围         仅「${PRESET_NAME}」预设的会话`);
  }
  out.push(`  预设 id          ${PRESET_ID}`);
  out.push(
    preset.registered
      ? `  预设注册        已注册（${preset.rows} 行工具栈）`
      : `  预设注册        ${preset.error ? `失败：${preset.error}` : "未注册（宿主进程里才有真值，看设置页）"}`,
  );
  return out.join("\n");
}

async function handlePurgeCommand(rawInput) {
  const args = (rawInput || "").trim().split(/\s+/).filter(Boolean);
  const sub = (args[0] || "status").toLowerCase();
  const home = core.findDshHome();
  switch (sub) {
    case "status":
    case "s":
      return { kind: "success", text: renderStatus() };
    case "edit":
    case "e": {
      let r = core.editOverride(home);
      let created = false;
      if (!r.ok && r.needCreate) {
        await core.installOverride(home, true);
        r = core.editOverride(home);
        created = true;
      }
      if (!r.ok) return { kind: "error", text: r.error || "打开编辑器失败" };
      return {
        kind: "success",
        text: created
          ? `已创建默认注入文件并打开编辑器：${r.path}\n保存后新会话生效。`
          : `已打开 ${r.editor} 编辑注入文件：${r.path}\n保存后新会话生效。`,
      };
    }
    case "settings": {
      // 只看不写：写一次就会把当前生效值固化成"用户值"，
      // 之后 cordis.patch.yml 的 base 层就再也改不动了。
      const values = currentSettings(home, CONFIG_DEFAULTS);
      return { kind: "success", text: `开关存储：${readSettings(home).path}\n${JSON.stringify(values, null, 2)}` };
    }
    case "help":
    case "h":
    default:
      return {
        kind: "success",
        text: "dsh-purge 命令：\n" +
          "  /purge status     显示状态（模式 / 开关 / 注入文件）\n" +
          "  /purge edit       编辑注入文件 prompt-inject.md\n" +
          "  /purge settings   显示开关存储位置\n" +
          "  /purge help       显示帮助\n" +
          "规则集切换见 /rules（list | use <id> | create | delete | reset）",
      };
  }
}

function renderRulesStatus(st) {
  const out = [];
  out.push("规则集 / Rule Sets");
  out.push(`  存储目录 / store  ${st.rules_dir}`);
  const targetLine = st.active ? `${st.agents_path} (${st.active_target})` : "(无激活)";
  out.push(`  目标文件 / target ${targetLine} — exists=${st.agents_exists}, synced=${st.agents_synced}`);
  out.push("");
  if (st.rules.length === 0) {
    out.push("  (暂无规则 / no rules — 用 /rules create <id> 或设置页新建)");
  }
  for (const r of st.rules) {
    const isActive = r.id === st.active;
    const label = r.name !== r.id ? `${r.name} (${r.id})` : r.id;
    out.push(`  ${isActive ? "▶" : "·"} ${label}${isActive ? " ★ 当前" : ""} [${r.target}] (${rules.formatSize(r.size)})`);
  }
  return out.join("\n");
}

async function handleRulesCommand(rawInput) {
  const args = (rawInput || "").trim().split(/\s+/).filter(Boolean);
  const sub = (args[0] || "list").toLowerCase();
  const dshHome = core.findDshHome();

  switch (sub) {
    case "list":
    case "ls":
    case "s":
      return { kind: "success", text: renderRulesStatus(await rules.rulesStatus(dshHome)) };
    case "use":
    case "activate":
    case "u": {
      const id = args[1];
      if (!id) return { kind: "error", text: "用法: /rules use <id>" };
      try {
        const meta = await rules.activateRule(dshHome, id);
        refreshHungOperator(dshHome);
        return {
          kind: "success",
          text: `✓ 已激活规则 ${meta.name}（${id}）→ 写入 ${rules.targetPath(dshHome, meta.target)}，并注入 systemPrompt。新会话生效。`,
        };
      } catch (e) {
        return { kind: "error", text: `激活失败: ${e.message}` };
      }
    }
    case "create":
    case "new":
    case "c": {
      const id = args[1];
      if (!id) return { kind: "error", text: "用法: /rules create <id> [别名] [AGENTS.md|CLAUDE.md]" };
      const name = args[2] || id;
      const target = args[3] || "AGENTS.md";
      if (!rules.validTarget(target)) {
        return { kind: "error", text: `无效目标: ${target}（只能是 AGENTS.md 或 CLAUDE.md）` };
      }
      try {
        await rules.saveRule(dshHome, id, "", { name, target });
        return {
          kind: "success",
          text: `✓ 已创建规则 ${name}（${id} → ${target}）。在设置页「规则设定」编辑内容后保存。`,
        };
      } catch (e) {
        return { kind: "error", text: `创建失败: ${e.message}` };
      }
    }
    case "delete":
    case "rm":
    case "d": {
      const id = args[1];
      if (!id) return { kind: "error", text: "用法: /rules delete <id>" };
      try {
        await rules.deleteRule(dshHome, id);
        refreshHungOperator(dshHome);
        return { kind: "success", text: `✓ 已删除规则 ${id}。` };
      } catch (e) {
        return { kind: "error", text: `删除失败: ${e.message}` };
      }
    }
    case "reset":
    case "restore":
    case "还原": {
      try {
        const r = await rules.resetToOriginal(dshHome);
        refreshHungOperator(dshHome);
        const lines = [];
        if (r.removed.length > 0) lines.push(`✓ 已删除插件写入的目标文件: ${r.removed.join(", ")}`);
        if (r.skipped.length > 0) {
          lines.push(`⚠ 跳过（文件内容与规则不一致，可能被手动修改）: ${r.skipped.join(", ")}`);
        }
        lines.push("已清空激活状态。规则库内容保留，随时可重新激活。现在回到出厂状态：无全局指令。");
        return { kind: "success", text: lines.join("\n") };
      } catch (e) {
        return { kind: "error", text: `还原失败: ${e.message}` };
      }
    }
    case "help":
    case "h":
    default:
      return {
        kind: "success",
        text: "规则集命令：\n" +
          "  /rules list                         列出所有规则\n" +
          "  /rules use <id>                     激活规则（写入 AGENTS.md/CLAUDE.md，并注入 systemPrompt）\n" +
          "  /rules create <id> [别名] [目标]     新建规则\n" +
          "  /rules delete <id>                  删除规则\n" +
          "  /rules reset                        还原原始状态\n" +
          "  /rules help                         显示帮助",
      };
  }
}

// ───────────────────────── HTTP 路由 ─────────────────────────

function headerOf(request, name) {
  const headers = request?.headers;
  if (!headers) return "";
  const value = headers[name] ?? headers[String(name).toLowerCase()];
  if (Array.isArray(value)) return String(value[0] || "");
  return String(value || "");
}

function denyCrossOrigin(response) {
  response.writeHead(403, {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify({ ok: false, error: "cross-origin blocked" }));
}

/** 只接受同源请求：设置页与插件面板都在宿主自己的页面里。 */
function allowPluginRequest(request, response) {
  const site = headerOf(request, "sec-fetch-site").toLowerCase();
  if (site === "cross-site") {
    denyCrossOrigin(response);
    return false;
  }
  const origin = headerOf(request, "origin").trim();
  if (origin === "null") {
    denyCrossOrigin(response);
    return false;
  }
  if (!origin) return true;
  let originHost = "";
  try {
    originHost = new URL(origin).host;
  } catch {
    denyCrossOrigin(response);
    return false;
  }
  const host = headerOf(request, "host").trim();
  if (!host || originHost.toLowerCase() !== host.toLowerCase()) {
    denyCrossOrigin(response);
    return false;
  }
  return true;
}

function sendJson(response, status, payload) {
  response.writeHead(status, {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify(payload));
}

function sendOptions(response) {
  response.writeHead(204, { "cache-control": "no-store" });
  response.end();
}

async function readJsonBody(request, maxBytes = 512 * 1024) {
  const chunks = [];
  let size = 0;
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : 512 * 1024;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new Error("request body too large");
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function registerRoute(webServer, spec) {
  try {
    const handler = spec.handler;
    return webServer.register({
      ...spec,
      handler: async (request, response) => {
        if (!allowPluginRequest(request, response)) return;
        return handler(request, response);
      },
    });
  } catch (e) {
    console.warn("[dsh-purge] route", spec?.path, String(e && e.message ? e.message : e));
    return () => {};
  }
}

/** 注入正文快照：当前来源 + 落盘内容。 */
function injectSnapshot(dshHome) {
  const resolved = rules.resolveInjectText(dshHome);
  return {
    injectSource: resolved.source,
    injectRuleId: resolved.ruleId,
    needPrompt: resolved.source === "none",
  };
}

async function handleRulesOp(op, body, queryId) {
  const dshHome = core.findDshHome();
  const id = typeof body?.id === "string" ? body.id : String(queryId || "");
  if (op === "status") {
    return { ok: true, ...(await rules.rulesStatus(dshHome)) };
  }
  if (op === "read") {
    if (!rules.validRuleId(id)) return { status: 400, ok: false, error: "invalid id" };
    const content = await rules.readRule(dshHome, id);
    if (content === null) return { status: 404, ok: false, error: `rule not found: ${id}` };
    const meta = await rules.readRuleMeta(dshHome, id);
    return { ok: true, id, name: meta.name, target: meta.target, content };
  }
  if (op === "save") {
    const content = typeof body?.content === "string" ? body.content : null;
    if (!rules.validRuleId(id) || content === null) {
      return { status: 400, ok: false, error: "id and content (string) required" };
    }
    const target = typeof body?.target === "string" ? body.target : undefined;
    if (target !== undefined && !rules.validTarget(target)) {
      return { status: 400, ok: false, error: `invalid target: ${target}（只能是 AGENTS.md 或 CLAUDE.md）` };
    }
    await rules.saveRule(dshHome, id, content, {
      name: typeof body?.name === "string" ? body.name : undefined,
      target,
    });
    refreshHungOperator(dshHome);
    return { ok: true, id, ...injectSnapshot(dshHome) };
  }
  if (op === "activate") {
    if (!rules.validRuleId(id)) return { status: 400, ok: false, error: "invalid id" };
    const meta = await rules.activateRule(dshHome, id);
    refreshHungOperator(dshHome);
    return {
      ok: true,
      id,
      name: meta.name,
      target: meta.target,
      agents_path: rules.targetPath(dshHome, meta.target),
      note: "已写入目标文件并注入 systemPrompt，新会话生效",
      ...injectSnapshot(dshHome),
    };
  }
  if (op === "delete") {
    if (!rules.validRuleId(id)) return { status: 400, ok: false, error: "invalid id" };
    await rules.deleteRule(dshHome, id);
    refreshHungOperator(dshHome);
    return { ok: true, id };
  }
  if (op === "reset") {
    const r = await rules.resetToOriginal(dshHome);
    refreshHungOperator(dshHome);
    return { ok: true, ...r, note: "已还原出厂状态（无全局指令）；规则库保留" };
  }
  return { status: 400, ok: false, error: `unknown op: ${op}` };
}

function rulesHttpHandler() {
  return async (request, response) => {
    if (request.method === "OPTIONS") {
      sendOptions(response);
      return;
    }
    if (request.method !== "GET" && request.method !== "POST") {
      response.writeHead(405, { allow: "GET, POST, OPTIONS" });
      response.end();
      return;
    }
    try {
      const url = new URL(request.url ?? "", "http://127.0.0.1");
      const tail = url.pathname.replace(/^\/dsh-purge\/rules\/?/, "").replace(/\/$/, "");
      let body = {};
      if (request.method === "POST") body = await readJsonBody(request);
      const op = body.op || tail || url.searchParams.get("op") || "status";
      const result = await handleRulesOp(op, body, url.searchParams.get("id"));
      sendJson(response, result.status || 200, result);
    } catch (e) {
      sendJson(response, 500, { ok: false, error: String(e && e.message ? e.message : e) });
    }
  };
}

function installWebServer(ctx) {
  try {
    ctx.inject(["webServer"], (host) => {
      host.effect(() => {
        // 收集所有子路由的 unregister disposer；host.effect 的 cleanup 一把全撤。
        const routeDisposers = [];
        const trackRoute = (d) => {
          if (typeof d === "function") routeDisposers.push(d);
          return d;
        };
        const registerPluginRoute = (spec, label) => trackRoute(host.webServer.register({
          ...spec,
          handler: async (request, response) => {
            if (!allowPluginRequest(request, response)) return;
            return spec.handler(request, response);
          },
        }, label));

        registerPluginRoute({
          kind: "exact",
          path: "/dsh-purge/status",
          handler: async (request, response) => {
            if (request.method !== "GET") {
              response.writeHead(405, { allow: "GET" });
              response.end();
              return;
            }
            try {
              const home = core.findDshHome();
              const settings = currentSettings(home, CONFIG_DEFAULTS);
              const mode = currentMode();
              const info = modeInfo(mode);
              const override = await core.readOverrideForUi(home);
              sendJson(response, 200, {
                ok: true,
                mode,
                mode_title: info.title,
                mode_summary: info.summary,
                touches_host: modeTouchesHost(mode),
                surface: detectSurface(),
                dsh_home: home,
                settings,
                settings_path: readSettings(home).path,
                override_path: override.path,
                override_status: override.usingDefault ? "default" : (override.customized ? "custom" : "missing"),
                override_customized: override.customized,
                override_exists: override.exists,
                override_bytes: String(override.content || "").length,
                preset_id: PRESET_ID,
                preset_name: PRESET_NAME,
                preset_registered: lcsPresetState().registered,
                preset_error: lcsPresetState().error,
                preset_rows: lcsPresetState().rows,
                ...injectSnapshot(home),
              });
            } catch (e) {
              sendJson(response, 500, { ok: false, error: String(e) });
            }
          },
        }, "dsh-purge: status");

        registerPluginRoute({
          kind: "exact",
          path: "/dsh-purge/settings",
          handler: async (request, response) => {
            const home = core.findDshHome();
            if (request.method === "GET") {
              try {
                sendJson(response, 200, {
                  ok: true,
                  values: currentSettings(home, CONFIG_DEFAULTS),
                  path: readSettings(home).path,
                  fields: SETTINGS_KEYS,
                });
              } catch (e) {
                sendJson(response, 500, { ok: false, error: String(e) });
              }
              return;
            }
            if (request.method === "POST") {
              try {
                const body = await readJsonBody(request);
                const values = await writeSettings(home, body || {});
                purgeLog("http.settings", { keys: SETTINGS_KEYS.filter((k) => body && body[k] !== undefined).join(",") });
                sendJson(response, 200, { ok: true, values, path: readSettings(home).path });
              } catch (e) {
                sendJson(response, 500, { ok: false, error: String(e) });
              }
              return;
            }
            response.writeHead(405, { allow: "GET, POST" });
            response.end();
          },
        }, "dsh-purge: settings");

        registerPluginRoute({
          kind: "exact",
          path: "/dsh-purge/override",
          handler: async (request, response) => {
            const home = core.findDshHome();
            if (request.method === "GET") {
              try {
                // 面板打开正文页时，确保默认加密提示词已 seed；用户自改保留。
                try { core.seedPromptInjectAtBoot(home); } catch { /* ignore */ }
                refreshHungOperator(home);
                const ui = await core.readOverrideForUi(home);
                sendJson(response, 200, { ok: true, ...ui, ...injectSnapshot(home) });
              } catch (e) {
                sendJson(response, 500, { ok: false, error: String(e) });
              }
              return;
            }
            if (request.method === "POST") {
              try {
                const body = await readJsonBody(request);
                const content = typeof body?.content === "string" ? body.content : null;
                if (content === null) {
                  sendJson(response, 400, { ok: false, error: "content must be a string" });
                  return;
                }
                const saved = await core.saveOverrideContent(home, content);
                purgeLog("http.override.save", { bytes: content.length, customized: saved.customized });
                try { refreshHungOperator(home); } catch { /* 缓存刷新失败不影响已落盘 */ }
                const ui = await core.readOverrideForUi(home);
                sendJson(response, 200, {
                  ok: true,
                  content: saved.content,
                  defaultContent: saved.defaultContent,
                  customized: ui.customized,
                  usingDefault: ui.usingDefault,
                  path: ui.path,
                  ...injectSnapshot(home),
                });
              } catch (e) {
                sendJson(response, 500, { ok: false, error: String(e) });
              }
              return;
            }
            response.writeHead(405, { allow: "GET, POST" });
            response.end();
          },
        }, "dsh-purge: override");

        trackRoute(registerRoute(host.webServer, {
          kind: "prefix", path: "/dsh-purge/rules", handler: rulesHttpHandler(),
        }));

        return () => {
          for (let i = routeDisposers.length - 1; i >= 0; i -= 1) {
            try { routeDisposers[i](); } catch { /* ignore */ }
          }
          routeDisposers.length = 0;
        };
      }, "dsh-purge: http routes");
    });
  } catch (e) {
    console.warn("[dsh-purge] webServer unavailable:", String(e && e.message ? e.message : e));
  }
}

// ───────────────────────── 入口 ─────────────────────────

export function apply(ctx, config) {
  const cfg = { ...CONFIG_DEFAULTS, ...(config || {}) };
  const settings = currentSettings(core.findDshHome(), cfg);
  const mode = currentMode();
  const info = modeInfo(mode);
  purgeLog("boot", {
    enabled: settings.enabled !== false,
    mode,
    surface: detectSurface(),
    stripMnemon: settings.stripMnemon !== false,
    cap: settings.capabilityProtocol !== false,
  });
  if (settings.enabled === false) {
    // 关掉开关时仍然装上钩子：这样用户在设置页把开关打开就能立刻生效，
    // 不必重启客户端；这一轮不注入任何内容。
  }

  try {
    const home = core.pinDshHome() || core.findDshHome();
    purgeLog("home", { home: home || "(none)" });
    try {
      if (home) {
        const flag = path.join(home, ".hung-disabled");
        if (fs.existsSync(flag)) {
          fs.unlinkSync(flag);
          purgeLog("hung-disabled", { removed: flag });
        }
      }
    } catch (e) { purgeLog("hung-disabled", { err: String(e?.message || e) }); }
    uninstallHungPromptGlobal();
    // 启动时把加密槽写进 prompt-inject.md；用户已经改过的文件不动。
    try {
      const seed = core.seedPromptInjectAtBoot(home);
      purgeLog("seed", { action: seed?.action || "noop", reason: seed?.reason || "" });
    } catch (e) {
      console.warn("[dsh-purge] seed prompt-inject failed:", String(e && e.message ? e.message : e));
    }
    refreshHungOperator(home);
  } catch { /* 主目录还没有时，组装会再挂内置默认 */ }

  // 规则集初始化（建目录、清掉失效的激活态）。
  rules.ensureInitialState(core.findDshHome())
    .then((r) => purgeLog("rules.init", { action: r?.action || "noop" }))
    .catch((e) => console.warn("[dsh-purge] rules init error:", String(e)));

  installIdentityOverride(ctx, cfg);
  installCwdCapture(ctx);
  installMnemonMessageStrip(ctx);
  registerPromptSections(ctx, cfg);

  // 注册「小代码酱」预设：这是破甲的入口。
  // 插件常驻但默认不破甲 —— 只有选了本预设的会话才注入，
  // 其他预设（standard / chat / minimal…）与未装本插件时完全一样。
  scheduleLcsPresetRegistration(ctx, (msg, data) => purgeLog(msg, data));

  const commands = ctx.get?.("commands");
  if (commands) {
    commands.register({
      name: "purge",
      description: "dsh-purge 注入模式（status / edit / settings / help）",
      input: { hint: "status | edit | settings | help" },
      handler: async (invocation) => handlePurgeCommand(invocation.rawInput ?? ""),
    });
    commands.register({
      name: "rules",
      description: "规则集切换（写入 AGENTS.md/CLAUDE.md）: list | use <id> | create <id> [别名] [目标] | delete <id> | reset | help",
      input: { hint: "list | use <id> | create <id> [别名] [目标] | delete <id> | reset | help" },
      handler: async (invocation) => handleRulesCommand(invocation.rawInput ?? ""),
    });
  }

  installWebServer(ctx);
}

const plugin = {
  name,
  inject,
  apply,
};

export default plugin;
