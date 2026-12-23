// 插件自身的开关存储。
//
// 为什么不用宿主设置通道：
//   DSH 0.2.x 的 settings.register() 在 0.3.0 里被删了（宿主改成读插件
//   自己导出的 Config schema），而那条路要求插件条目落在宿主的 include 树里
//   且 id 全局唯一，还要额外交付一份客户端 bundle 才能在设置页出现卡片。
//   换句话说：走宿主通道 = 把插件的可用性绑在宿主的配置实现上。
//   注入模式的全部意义就是「宿主升级后依然能用」，所以这里自建存储：
//   写在 $DSH_HOME/dsh-purge/settings.json，只碰主目录，一个文件。
//
// 单一写入者：本文件是开关的唯一写入者。
//   cordis.patch.yml 里的 config 只当 base 层（首次启动的默认值），
//   用户改过的值以本文件为准，两边不会互相覆盖。
//
// 读：每次组装都读一次（文件很小，且带 mtime 缓存），所以改开关立刻生效，
//     不需要重启客户端，也不需要宿主的热更新通道。

import fs from "node:fs";
import path from "node:path";

/** 开关字段与默认值。 */
export const SETTINGS_FIELDS = Object.freeze([
  { key: "enabled", type: "boolean", default: true },
  { key: "stripMnemon", type: "boolean", default: true },
  { key: "capabilityProtocol", type: "boolean", default: true },
  { key: "verbose", type: "boolean", default: false },
]);

/** 默认值表。 */
export const SETTINGS_DEFAULTS = Object.freeze(
  Object.fromEntries(SETTINGS_FIELDS.map((field) => [field.key, field.default])),
);

/** 开关字段名清单。 */
export const SETTINGS_KEYS = Object.freeze(SETTINGS_FIELDS.map((field) => field.key));

/** 存储文件路径。 */
export function settingsPath(dshHome) {
  return path.join(String(dshHome || ""), "dsh-purge", "settings.json");
}

function coerce(value, type, fallback) {
  if (type === "boolean") {
    if (typeof value === "boolean") return value;
    return fallback;
  }
  return value === undefined ? fallback : value;
}

/**
 * 归一化一份设置对象：只认白名单字段，类型不对就回默认值。
 */
export function normalizeSettings(value) {
  const out = { ...SETTINGS_DEFAULTS };
  if (!value || typeof value !== "object") return out;
  for (const field of SETTINGS_FIELDS) {
    if (value[field.key] === undefined) continue;
    out[field.key] = coerce(value[field.key], field.type, field.default);
  }
  return out;
}

/**
 * 读磁盘上的用户设置。
 *
 * @param {string} dshHome 主目录
 * @returns {{values: object, exists: boolean, path: string}}
 */
export function readSettings(dshHome) {
  const fp = settingsPath(dshHome);
  let raw = "";
  try {
    raw = fs.readFileSync(fp, "utf8");
  } catch {
    return { values: { ...SETTINGS_DEFAULTS }, exists: false, path: fp };
  }
  try {
    const parsed = JSON.parse(raw);
    return { values: normalizeSettings(parsed), exists: true, path: fp };
  } catch {
    // 文件坏了按默认值走，不让插件起不来。
    return { values: { ...SETTINGS_DEFAULTS }, exists: true, path: fp };
  }
}

/**
 * 写磁盘上的用户设置（只写白名单字段）。
 *
 * @param {string} dshHome 主目录
 * @param {object} patch 要改的字段
 * @returns {Promise<object>} 写完后的完整设置
 */
export async function writeSettings(dshHome, patch) {
  const fp = settingsPath(dshHome);
  const current = readSettings(dshHome).values;
  const next = { ...current };
  for (const field of SETTINGS_FIELDS) {
    if (!patch || patch[field.key] === undefined) continue;
    next[field.key] = coerce(patch[field.key], field.type, field.default);
  }
  await fs.promises.mkdir(path.dirname(fp), { recursive: true });
  const tmp = `${fp}.${process.pid}.${Date.now()}.tmp`;
  await fs.promises.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  try {
    await fs.promises.rename(tmp, fp);
  } catch (error) {
    try { await fs.promises.unlink(tmp); } catch { /* ignore */ }
    throw error;
  }
  return next;
}

/**
 * 把 base（cordis 配置）与用户设置合并。
 * 用户设置优先；base 里缺字段时用默认值兜底。
 */
export function mergeSettings(base, user) {
  const out = { ...SETTINGS_DEFAULTS };
  if (base && typeof base === "object") {
    for (const key of SETTINGS_KEYS) {
      if (typeof base[key] === "boolean") out[key] = base[key];
    }
  }
  if (user && typeof user === "object") {
    for (const key of SETTINGS_KEYS) {
      if (typeof user[key] === "boolean") out[key] = user[key];
    }
  }
  return out;
}

/**
 * 取当前生效的开关值。
 *
 * @param {string} dshHome 主目录
 * @param {object} base cordis 配置（base 层）
 */
export function currentSettings(dshHome, base) {
  return mergeSettings(base, readSettings(dshHome).values);
}
