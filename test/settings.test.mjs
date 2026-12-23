// 开关存储回归测试：base 层 / 用户层 / 默认值三者的优先级。
//
// 背景：开关存在 $DSH_HOME/dsh-purge/settings.json（用户层），
// cordis.patch.yml 里的 config 是 base 层，内置默认值是兜底。
// 正确顺序应该是：默认值 < base 层 < 用户层。
//
// 曾经的 bug：readSettings 在文件不存在时返回"默认值"当作用户值，
// 于是默认值把 base 层盖掉了 —— 管理员在 cordis.patch.yml 里写
// enabled: false 完全不起作用。
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  SETTINGS_DEFAULTS,
  SETTINGS_KEYS,
  currentSettings,
  explicitSettings,
  mergeSettings,
  readSettings,
  settingsPath,
  writeSettings,
} from "../lib/settings.js";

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

const home = mkdtempSync(join(tmpdir(), "purge-settings-"));

await check("没有用户文件时 base 层生效", () => {
  const read = readSettings(home);
  assert.equal(read.exists, false);
  assert.deepEqual(read.values, {}, "文件不存在时不该有用户值");
  assert.equal(currentSettings(home, { enabled: false }).enabled, false, "base 层被默认值盖掉了");
});

await check("用户层压过 base 层", () => {
  const merged = mergeSettings({ enabled: false, verbose: false }, { enabled: true });
  assert.equal(merged.enabled, true);
  assert.equal(merged.verbose, false, "base 层未被用户层覆盖");
  assert.equal(merged.capabilityProtocol, SETTINGS_DEFAULTS.capabilityProtocol, "没写过的字段回落默认值");
});

await check("explicitSettings 只认显式布尔字段", () => {
  const out = explicitSettings({ enabled: true, stripMnemon: "yes", verbose: undefined, bogus: 1 });
  assert.deepEqual(out, { enabled: true });
});

await check("写入后读回是完整四个字段", async () => {
  const written = await writeSettings(home, { stripMnemon: false });
  assert.equal(written.stripMnemon, false);
  assert.equal(written.enabled, SETTINGS_DEFAULTS.enabled);
  const onDisk = JSON.parse(readFileSync(settingsPath(home), "utf8"));
  assert.deepEqual(Object.keys(onDisk).sort(), [...SETTINGS_KEYS].sort());
  assert.equal(readSettings(home).values.stripMnemon, false, "用户层没读回来");
  assert.equal(currentSettings(home, { enabled: false }).enabled, true, "用户层没压过 base 层");
});

await check("文件坏了不阻断，按 base 层与默认值走", () => {
  const bad = mkdtempSync(join(tmpdir(), "purge-settings-bad-"));
  try {
    mkdirSync(dirname(settingsPath(bad)), { recursive: true });
    writeFileSync(settingsPath(bad), "{ not json", "utf8");
    const read = readSettings(bad);
    assert.equal(read.exists, true);
    assert.deepEqual(read.values, {});
    assert.equal(currentSettings(bad, { enabled: false }).enabled, false);
  } finally {
    rmSync(bad, { recursive: true, force: true });
  }
});

rmSync(home, { recursive: true, force: true });

console.log(`\n${passed} checks passed`);
