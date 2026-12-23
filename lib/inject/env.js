// 注入侧运行环境：主目录定位 + 原子写 + 提示词正文管理。
//
// 这一版从 lib/core.js 拆出来（原文件里 87 条宿主补丁占了绝大部分）。
// 拆分的边界很硬：**凡是会写宿主文件的函数都不在这里**。
// 注入模式只碰 $DSH_HOME 里的东西，因此宿主升级不会让这些函数失配。
//
// 迁移对照（来自 core.js）：
//   原子写          core.js:51-88   → atomicWriteSync / atomicWriteFile
//   主目录定位      core.js:1688-1715 → findDshHome（去掉 launcher/便携安装那条链）
//   提示词文件      core.js:2408-2458 → findOverrideFile 等
//   正文管理        core.js:8340-8653 → override 家族
import nodeFs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";

import { openSlot } from "../table-read.js";

const fs = nodeFs;
const fsp = nodeFs.promises;
const isWindows = process.platform === "win32";

/** 原子写：先写临时文件再 rename，断电或 EBUSY 都不会留下半截文件。 */
export function atomicWriteSync(fp, content, encoding = "utf8") {
  const dir = path.dirname(fp);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${fp}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, encoding);
  try {
    fs.renameSync(tmp, fp);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

/** 原子写的异步版。 */
export async function atomicWriteFile(fp, content, encoding = "utf8") {
  const dir = path.dirname(fp);
  await fsp.mkdir(dir, { recursive: true });
  const tmp = `${fp}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, content, encoding);
  try {
    await fsp.rename(tmp, fp);
  } catch (e) {
    try { await fsp.unlink(tmp); } catch { /* ignore */ }
    throw e;
  }
}

/** 原子拷贝：先拷到临时文件再 rename，源文件不会被读到半截。 */
export async function atomicCopyFile(src, dst) {
  const dir = path.dirname(dst);
  await fsp.mkdir(dir, { recursive: true });
  const tmp = `${dst}.${process.pid}.${Date.now()}.copytmp`;
  await fsp.copyFile(src, tmp);
  try {
    await fsp.rename(tmp, dst);
  } catch (e) {
    try { await fsp.unlink(tmp); } catch { /* ignore */ }
    throw e;
  }
}

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

/** 主目录长得像 .dsh / dsh-home 就算。 */
export function isDshHomeDir(dir) {
  if (!dir || !isDir(dir)) return false;
  const base = path.basename(path.normalize(dir)).toLowerCase();
  return base === ".dsh" || base === "dsh-home";
}

/** 目录里有主目录该有的东西，才认。 */
function homeHasHarnessData(dir) {
  if (!dir || !isDir(dir)) return false;
  return fs.existsSync(path.join(dir, "prompt-inject.md"))
    || fs.existsSync(path.join(dir, "profiles"))
    || fs.existsSync(path.join(dir, "cordis.patch.yml"));
}

/** 平台默认的主目录位置。 */
function platformHomeGuesses() {
  const home = os.homedir();
  if (process.platform === "darwin") {
    return [path.join(home, "Library", "Application Support", "DeepSeek Harness", "dsh-home")];
  }
  if (process.platform === "win32") {
    const appdata = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    const localapp = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return [
      path.join(appdata, "DeepSeek Harness", "dsh-home"),
      path.join(localapp, "DeepSeek Harness", "dsh-home"),
    ];
  }
  return [];
}

/**
 * 定位 $DSH_HOME。
 *
 * 顺序：环境变量 → 平台默认位置 → ~/.dsh。
 * 原版还会去找「便携安装的 launcher 旁边的 .dsh」，那是补丁链需要的
 * （补丁要同时打到多个安装），注入模式不需要，所以这里砍掉。
 */
export function findDshHome(options = {}) {
  const env = options.env ?? process.env;
  const fromEnv = env.DSH_HOME;
  if (fromEnv && String(fromEnv).trim()) return path.normalize(fromEnv.trim());
  const unix = path.join(os.homedir(), ".dsh");
  for (const guess of platformHomeGuesses()) {
    if (isDshHomeDir(guess) && homeHasHarnessData(guess)) return path.normalize(guess);
  }
  if (isDir(unix) && homeHasHarnessData(unix)) return unix;
  for (const guess of platformHomeGuesses()) {
    if (isDshHomeDir(guess)) return path.normalize(guess);
  }
  return unix;
}

/** 把本次解析到的主目录钉进环境变量，重启后的进程继续读这一份提示词。 */
export function pinDshHome() {
  const home = path.normalize(findDshHome() || "");
  if (!home) return "";
  const current = String(process.env.DSH_HOME || "").trim();
  if (!current) process.env.DSH_HOME = home;
  return path.normalize(findDshHome() || home);
}

/** 注入正文所在的文件。 */
export function findOverrideFile(dshHome) {
  return path.join(dshHome, "prompt-inject.md");
}

let committedOverride = null;

/** 本次进程里提示词框刚提交的正文；与磁盘上用户自改正文合并使用。 */
export function rememberCommittedOverride(dshHome, text) {
  const home = path.normalize(String(dshHome || ""));
  if (!home) return;
  committedOverride = { home, text: typeof text === "string" ? text : "" };
}

/** $DSH_HOME/prompt-inject.md 原文。注入按文件原样，不改换行、不裁剪。 */
export function readPromptInjectFileSync(dshHome) {
  const fp = findOverrideFile(dshHome);
  try {
    if (fp && fs.existsSync(fp)) return fs.readFileSync(fp, "utf8").replace(/^\uFEFF/, "");
  } catch {
    /* 读失败当空 */
  }
  return "";
}

/** 仅本进程提示词框提交；重启后为空，注入改读 prompt-inject.md。 */
export function peekCommittedOverride(dshHome) {
  if (!committedOverride) return null;
  const home = path.normalize(String(dshHome || ""));
  if (home !== committedOverride.home) return null;
  return committedOverride.text;
}

let hungOperatorPromptText = "";

/** 本进程挂上的操作者正文。没有框里刚提交的字时，就是插件加密默认。 */
export function hangOperatorPrompt(text) {
  hungOperatorPromptText = typeof text === "string" ? text : "";
}

export function hungOperatorPrompt() {
  return hungOperatorPromptText;
}

/** 正文归一化：统一换行、去首尾空白。 */
export function normalizeOverride(text) {
  return String(text ?? "").replace(/\r\n/g, "\n").trim();
}

export function hashOverride(text) {
  return createHash("sha256").update(normalizeOverride(text), "utf8").digest("hex");
}

/** 插件内置出厂默认（加密槽）。 */
export function defaultOverrideText() {
  const sealed = openSlot();
  return normalizeOverride(sealed) ? sealed : "";
}

export function defaultOverrideHash() {
  return hashOverride(defaultOverrideText());
}

export function overrideStatePath(dshHome) {
  return path.join(dshHome, "dsh-purge", "override-state.json");
}

export function readOverrideStateSync(dshHome) {
  const fp = overrideStatePath(dshHome);
  try {
    const raw = JSON.parse(fs.readFileSync(fp, "utf8"));
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

export async function readOverrideState(dshHome) {
  return readOverrideStateSync(dshHome);
}

export async function writeOverrideState(dshHome, state) {
  const fp = overrideStatePath(dshHome);
  await atomicWriteFile(fp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

export async function markOverrideCustomized(dshHome, customized, text, extra = {}) {
  const isExplicit = extra.explicitSave === true;
  await writeOverrideState(dshHome, {
    customized: Boolean(customized),
    explicitSave: isExplicit,
    hash: isExplicit ? "" : hashOverride(text ?? defaultOverrideText()),
    seedHash: defaultOverrideHash(),
    updatedAt: new Date().toISOString(),
  });
}

/**
 * 磁盘上这份正文是不是「上一次我们自己落盘写进去的」。
 * 必须先比这一步，再比内置默认：重新加密（embed-prompt）之后 defaultOverrideHash()
 * 一定会变，直接拿磁盘比新默认会把「插件自己写的旧默认」误判成「用户手改」。
 */
function overrideTextIsOurs(state, text) {
  const stamp = hashOverride(text);
  if (typeof state?.hash === "string" && state.hash === stamp) return true;
  if (typeof state?.seedHash === "string" && state.seedHash === stamp) return true;
  return false;
}

/** 插件默认血统：ChatML 头 + 小码酱标记。 */
const PLUGIN_DEFAULT_MARKS = [
  "<|im_start|>system:",
  "<project_instructions>",
  "Little Code Sauce",
];

export function looksLikePluginDefault(text) {
  const n = normalizeOverride(text);
  if (!n) return false;
  if (n === normalizeOverride(defaultOverrideText())) return true;
  return PLUGIN_DEFAULT_MARKS.every((mark) => n.includes(mark));
}

/** 点保存落下的原文必须保住。和当前加密槽不同的非空稿也保住。 */
export function isKeepableUserOverride(dshHome, text) {
  const incoming = normalizeOverride(text);
  if (!incoming) return false;
  const bundled = normalizeOverride(defaultOverrideText());
  if (incoming === bundled) return false;
  const state = readOverrideStateSync(dshHome);
  const stamp = hashOverride(text);
  if (typeof state?.seedHash === "string" && state.seedHash === stamp) return false;
  if (overrideTextIsOurs(state, text)) return false;
  return true;
}

export function isUserCustomizedOverrideSync(dshHome) {
  return isKeepableUserOverride(dshHome, readPromptInjectFileSync(dshHome));
}

export async function isUserCustomizedOverride(dshHome) {
  return isUserCustomizedOverrideSync(dshHome);
}

export async function overrideStatus(_dshHome) {
  if (normalizeOverride(defaultOverrideText())) return "default";
  return "missing";
}

/** 设置框显示 $DSH_HOME/prompt-inject.md；尚未落下时预览加密默认。 */
export async function readOverrideForUi(dshHome) {
  const fp = findOverrideFile(dshHome);
  const defaultContent = defaultOverrideText();
  const disk = readPromptInjectFileSync(dshHome);
  let exists = false;
  try { exists = fs.existsSync(fp); } catch { exists = false; }
  const hasDisk = Boolean(normalizeOverride(disk));
  const customized = isUserCustomizedOverrideSync(dshHome);
  const content = hasDisk ? disk : defaultContent;
  return {
    path: fp,
    exists: exists && hasDisk,
    empty: !normalizeOverride(content),
    customized,
    usingDefault: hasDisk && !customized,
    content,
    defaultContent,
  };
}

function writeOverrideStateSync(dshHome, state) {
  atomicWriteSync(overrideStatePath(dshHome), `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

/**
 * 组装/对话读磁盘 prompt-inject.md。点保存落下的用户稿不覆盖。
 * 缺文件或仍是插件自己落盘的旧默认时，才把当前槽同步上去。
 */
export function syncPromptInjectOnDiskSync(dshHome) {
  const home = path.normalize(String(dshHome || findDshHome() || ""));
  if (!home) return { action: "skip", reason: "no_home" };
  const bundled = defaultOverrideText();
  const bundledNorm = normalizeOverride(bundled);
  if (!bundledNorm) return { action: "skip", reason: "empty_slot" };
  const fp = findOverrideFile(home);
  const diskRaw = readPromptInjectFileSync(home);
  const diskNorm = normalizeOverride(diskRaw);
  if (isKeepableUserOverride(home, diskRaw)) {
    return { action: "keep", reason: "user_custom" };
  }
  if (diskNorm === bundledNorm) {
    return { action: "keep", reason: "current" };
  }
  try {
    atomicWriteSync(fp, bundled, "utf8");
    writeOverrideStateSync(home, {
      customized: false,
      explicitSave: false,
      hash: hashOverride(bundled),
      seedHash: defaultOverrideHash(),
      updatedAt: new Date().toISOString(),
    });
  } catch (error) {
    return { action: "error", reason: String(error && error.message ? error.message : error) };
  }
  return { action: "wrote", reason: diskNorm ? "refresh_default" : "seed_default" };
}

/** 启动时把加密槽喂到磁盘，并给出更细的 action 名字。 */
export function seedPromptInjectAtBoot(dshHome) {
  const home = path.normalize(String(dshHome || findDshHome() || ""));
  const fp = home ? findOverrideFile(home) : "";
  const result = syncPromptInjectOnDiskSync(home);
  const base = { path: fp, reason: result.reason || "" };
  switch (result.action) {
    case "wrote":
      return { ...base, action: result.reason === "refresh_default" ? "refresh_default" : "seed_default" };
    case "keep":
      if (result.reason === "current") return { ...base, action: "current" };
      return { ...base, action: "kept_user_custom" };
    case "skip":
      if (result.reason === "empty_slot") return { ...base, action: "empty_slot" };
      return { ...base, action: "error" };
    case "error":
      return { ...base, action: "error" };
    default:
      return { ...base, action: result.action || "error" };
  }
}

/** 把加密槽写入 $DSH_HOME/prompt-inject.md（用户自改时不覆盖）。 */
export async function installOverride(dshHome, force = false) {
  const fp = findOverrideFile(dshHome);
  await fsp.mkdir(dshHome, { recursive: true });
  const bundled = defaultOverrideText();
  if (!normalizeOverride(bundled)) return fs.existsSync(fp) ? "empty" : "missing";
  let disk = "";
  if (fs.existsSync(fp)) {
    try { disk = await fsp.readFile(fp, "utf8"); } catch { disk = ""; }
  }
  if (!force && normalizeOverride(disk) && isKeepableUserOverride(dshHome, disk)) {
    await markOverrideCustomized(dshHome, true, disk);
    return "exists";
  }
  if (!force && await isUserCustomizedOverride(dshHome)) return "exists";
  if (!force && normalizeOverride(disk) && normalizeOverride(disk) === normalizeOverride(bundled)) {
    await markOverrideCustomized(dshHome, false, bundled);
    return "exists";
  }
  await fsp.writeFile(fp, bundled, "utf8");
  await markOverrideCustomized(dshHome, false, bundled);
  return "wrote";
}

/** 提示词框提交：框里仍是插件默认血统或空 → 刷当前加密槽；只有用户另写的稿才按框落盘。 */
export async function commitOverrideOnApply(dshHome, incoming) {
  const home = path.normalize(String(dshHome || findDshHome() || ""));
  if (!home) return { action: "skip", reason: "no_home" };
  let effective = typeof incoming === "string" ? incoming : null;
  if (effective === null) {
    try { effective = readPromptInjectFileSync(home); } catch { effective = ""; }
  }
  if (typeof effective === "string" && normalizeOverride(effective) && isKeepableUserOverride(home, effective)) {
    const saved = await saveOverrideContent(home, effective);
    return { ...saved, action: "saved_user" };
  }
  const diskRaw = readPromptInjectFileSync(home);
  const diskNorm = normalizeOverride(diskRaw);
  const bundledNorm = normalizeOverride(defaultOverrideText());
  if (diskNorm && diskNorm !== bundledNorm) {
    await markOverrideCustomized(dshHome, true, diskRaw, { explicitSave: true });
    rememberCommittedOverride(home, diskRaw);
    return { action: "kept_user_custom", path: findOverrideFile(home), content: diskRaw };
  }
  const seed = seedPromptInjectAtBoot(home);
  try {
    rememberCommittedOverride(home, readPromptInjectFileSync(home) || defaultOverrideText());
  } catch { /* hang 仍会在 refresh 时再钉 */ }
  return seed;
}

/** 落盘用户稿。 */
export async function saveOverrideContent(dshHome, content) {
  const bundled = defaultOverrideText();
  const incoming = typeof content === "string" ? content : "";
  const home = path.normalize(dshHome);
  const fp = findOverrideFile(home);
  await fsp.mkdir(home, { recursive: true });
  const handle = await fsp.open(fp, "w");
  try {
    await handle.writeFile(incoming, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  const customized = Boolean(normalizeOverride(incoming))
    && normalizeOverride(incoming) !== normalizeOverride(bundled);
  rememberCommittedOverride(home, incoming);
  if (!String(process.env.DSH_HOME || "").trim()) process.env.DSH_HOME = home;
  await markOverrideCustomized(home, customized, incoming, { explicitSave: true });
  return { path: fp, customized, content: incoming, defaultContent: bundled, explicitSave: true };
}

/** 用系统编辑器打开注入正文。 */
export function editOverride(dshHome) {
  const fp = findOverrideFile(dshHome);
  if (!fs.existsSync(fp)) {
    return { ok: false, needCreate: true, path: fp };
  }
  const raw = (process.env.EDITOR || "").trim();
  let cmd;
  let args;
  if (raw) {
    const tokens = raw.match(/"([^"]*)"|'([^']*)'|(\S+)/g) || [];
    const parsed = tokens.map((t) => t.replace(/^['"]|['"]$/g, ""));
    cmd = parsed[0] || (isWindows ? "notepad" : "vi");
    args = [...parsed.slice(1), fp];
  } else {
    cmd = isWindows ? "notepad" : "vi";
    args = [fp];
  }
  const child = spawn(cmd, args, {
    stdio: "inherit",
    detached: false,
    windowsHide: true,
    shell: false,
  });
  return { ok: true, editor: cmd, args, path: fp, child };
}
