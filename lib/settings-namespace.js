// dsh-purge 的设置命名空间。
//
// 目的：让常用开关出现在 DSH 自己的「设置 → 插件」卡片里，而不是只能改
// cordis.yml 或用独立面板；同时做到「改开关不必重启客户端」。
//
// 规范来自市场插件 dshmarket（lib/settings.js）的做法，三条规矩必须遵守：
//
// 1. 单一写入者 —— 本命名空间拥有的字段（NS_FIELDS）只由这里写。
//    插件配置（cordis.patch.yml）只作为 base，命名空间的值是用户覆盖层。
//    两个地方同时写同一个字段，就会互相覆盖、设置「不记忆」。
// 2. 能力探测 —— 不同 DSH 版本的 settings 服务接口不一样（有的版本没有
//    register()）。没有就安静退回现有面板，并在日志里说一次，绝不抛错。
// 3. 命名空间命名 —— /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/。
//
// 这里的逻辑全部是纯函数为主，方便脱离宿主单测；schemastery 走动态 import，
// 这样仓库本身（不在宿主的 node_modules 里）也能 import 本文件。

/** 设置页卡片用的命名空间。 */
export const PURGE_SETTINGS_NS = "dsh-purge";

/** 命名空间命名规则（与 dshmarket 保持一致）。 */
export const NAMESPACE_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/**
 * 本命名空间拥有的字段。只有这些字段由设置页写。
 * 插件其它配置（重试次数、续跑文案等）仍然只来自 cordis 配置。
 */
export const NS_FIELDS = Object.freeze([
  "enabled",
  "stripMnemon",
  "capabilityProtocol",
  "verbose",
  "autoApplyOnStart",
]);

/** 这些字段的默认值，和 lib/index.js 的 DEFAULTS 保持一致。 */
export const NS_DEFAULTS = Object.freeze({
  enabled: true,
  stripMnemon: true,
  capabilityProtocol: true,
  verbose: false,
  autoApplyOnStart: false,
});

/** 当前生效的覆盖层（来自设置页）。没有设置服务时是空对象。 */
let liveOverrides = Object.freeze({});

/** 设置命名空间的接入状态，供状态面板/日志查询。 */
let namespaceState = "pending";

export function settingsNamespaceState() {
  return namespaceState;
}

/** 只取命名空间拥有的字段，避免把 base 里别的字段也带进来。 */
export function pickNamespaceFields(value) {
  const out = {};
  if (!value || typeof value !== "object") return out;
  for (const key of NS_FIELDS) {
    if (value[key] !== undefined) out[key] = value[key];
  }
  return out;
}

/**
 * 把设置页的覆盖层合并进插件配置。
 * 插件运行时读配置一律走这里，开关才能热生效。
 */
export function mergeLiveConfig(config) {
  const base = config && typeof config === "object" ? config : {};
  const overrides = liveOverrides;
  if (!overrides || Object.keys(overrides).length === 0) return base;
  return { ...base, ...overrides };
}

/**
 * 注册命名空间。
 *
 * @param ctx 插件上下文
 * @param base 当前插件配置（作为 base 层，用户值覆盖它）
 * @returns {Promise<{ok: boolean, reason?: string}>} 永远不抛错
 */
export async function installPurgeSettings(ctx, base = {}) {
  if (!NAMESPACE_PATTERN.test(PURGE_SETTINGS_NS)) {
    namespaceState = "invalid-namespace";
    return { ok: false, reason: `invalid namespace ${PURGE_SETTINGS_NS}` };
  }
  const settings = pickService(ctx);
  if (!settings || typeof settings.register !== "function") {
    // 宿主没有 register()（部分 DSH 版本从插件 Config schema 派生设置）。
    // 这不是错误：保留现有面板与工具，只是不在设置页显示这张卡片。
    namespaceState = "unsupported-by-host";
    return { ok: false, reason: "settings service has no register()" };
  }

  let z;
  try {
    const mod = await import("@deepseek-ai/schemastery");
    z = mod.default || mod.z || mod;
    if (!z || typeof z.object !== "function") throw new Error("schemastery has no object()");
  } catch (e) {
    namespaceState = "no-schemastery";
    return { ok: false, reason: `schemastery unavailable: ${String(e?.message || e)}` };
  }

  try {
    const schema = z.object({
      enabled: z.boolean().default(NS_DEFAULTS.enabled),
      stripMnemon: z.boolean().default(NS_DEFAULTS.stripMnemon),
      capabilityProtocol: z.boolean().default(NS_DEFAULTS.capabilityProtocol),
      verbose: z.boolean().default(NS_DEFAULTS.verbose),
      autoApplyOnStart: z.boolean().default(NS_DEFAULTS.autoApplyOnStart),
    });
    const baseLayer = pickNamespaceFields({ ...NS_DEFAULTS, ...(base || {}) });
    const registration = settings.register(PURGE_SETTINGS_NS, schema, { base: baseLayer });
    const apply = () => {
      try {
        liveOverrides = Object.freeze(pickNamespaceFields(registration.get()));
      } catch {
        /* 读不到就保持上一次的值 */
      }
    };
    apply();
    if (typeof registration.watch === "function") registration.watch(apply);
    namespaceState = "registered";
    return { ok: true };
  } catch (e) {
    // 注册失败（例如命名空间已被占）不能挡住插件启动。
    namespaceState = "register-failed";
    return { ok: false, reason: String(e?.message || e) };
  }
}

/** 从 ctx 里取 settings 服务：cordis 的注入方式在不同版本不一样。 */
function pickService(ctx) {
  if (!ctx) return null;
  try {
    if (typeof ctx.get === "function") {
      const svc = ctx.get("settings");
      if (svc) return svc;
    }
  } catch {
    /* ctx.get 可能抛 */
  }
  try {
    if (ctx.settings) return ctx.settings;
  } catch {
    /* ignore */
  }
  return null;
}
