// 设置命名空间的纯逻辑测试。
//
// 这里只测不依赖宿主的部分：字段归属、合并语义、命名规则。
// 真正注册那一步要宿主 settings 服务，放在真机验证里（见 docs/插件机制原理与维护指南.md §7）。
import assert from "node:assert/strict";
import {
  NS_FIELDS,
  NS_DEFAULTS,
  NAMESPACE_PATTERN,
  PURGE_SETTINGS_NS,
  mergeLiveConfig,
  pickNamespaceFields,
  settingsNamespaceState,
} from "../lib/settings-namespace.js";

let passed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`✓ ${name}`);
  } catch (error) {
    console.error(`✗ ${name}\n  ${error.message}`);
    process.exitCode = 1;
  }
}

await check("the namespace name matches the host's pattern", () => {
  assert.equal(NAMESPACE_PATTERN.test(PURGE_SETTINGS_NS), true, `${PURGE_SETTINGS_NS} is not a legal namespace`);
  assert.equal(PURGE_SETTINGS_NS, "dsh-purge");
});

await check("the namespace owns only its declared fields", () => {
  // 单一写入者：只有 NS_FIELDS 里的字段能由设置页写。
  assert.deepEqual(Object.keys(NS_DEFAULTS).sort(), [...NS_FIELDS].sort());
  const picked = pickNamespaceFields({ ...NS_DEFAULTS, retryMax: 9, postPrompt: "x" });
  assert.equal(picked.retryMax, undefined, "a foreign field leaked into the namespace");
  assert.equal(picked.postPrompt, undefined, "a foreign field leaked into the namespace");
  assert.equal(picked.enabled, true, "enabled was dropped");
});

await check("mergeLiveConfig keeps the base config when nothing is set", () => {
  const base = { enabled: true, retryMax: 3 };
  const merged = mergeLiveConfig(base);
  assert.equal(merged.retryMax, 3, "base fields were lost");
  assert.equal(merged.enabled, true);
});

await check("mergeLiveConfig never mutates the base config", () => {
  const base = { enabled: true };
  mergeLiveConfig(base);
  assert.deepEqual(base, { enabled: true }, "the base config was mutated");
});

await check("settingsNamespaceState starts before any host is contacted", () => {
  // 没有宿主时也必须能给出一个状态字符串，面板不能因为它崩掉。
  assert.equal(typeof settingsNamespaceState(), "string");
});

console.log(`\n${passed} checks passed`);
