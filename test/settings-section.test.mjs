// 设置页分区（settings.section）的接线自检。
//
// 背景：DSH 的「设置」左栏不是插件自己画的，而是由 settings.section 这个槽位
// 驱动的（内置分区 account/general/models/plugins/agent-presets 各自注册一条）。
// dsh-purge 想在设置里可管理，就必须自己注册一条分区，并写宿主设置命名空间。
//
// 这里做静态断言：注册形状、字段与命名空间一致、文案键两边都有。
// 真机表现（卡片出现、开关能改）要在装机的客户端里验证，静态测试兜住回归。

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { NS_FIELDS } from "../lib/settings-namespace.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const client = readFileSync(join(root, "client.js"), "utf8");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

/** 取出一个字典字面量（zh / en）的原文。 */
function dictBody(name) {
  const start = client.indexOf(`const ${name} = {`);
  assert.ok(start >= 0, `client.js 缺少 ${name} 字典`);
  const end = client.indexOf("\n\t\t};", start);
  assert.ok(end > start, `${name} 字典没有正常结束`);
  return client.slice(start, end);
}

/** 取 PURGE_SETTING_FIELDS 里声明的字段名。 */
function clientFields() {
  const m = client.match(/const PURGE_SETTING_FIELDS = Object\.freeze\(\[([\s\S]*?)\]\);/);
  assert.ok(m, "client.js 缺少 PURGE_SETTING_FIELDS");
  return [...m[1].matchAll(/key: "([^"]+)"/g)].map((x) => x[1]);
}

/** 取代码里引用到的 settings.* 文案键。 */
function usedLocaleKeys() {
  const keys = new Set();
  for (const m of client.matchAll(/t\("(settings\.[^"]+)"\)/g)) keys.add(m[1]);
  for (const m of client.matchAll(/(?:label|hint): "(settings\.[^"]+)"/g)) keys.add(m[1]);
  return [...keys].sort();
}

test("设置页分区注册形状正确", () => {
  assert.match(client, /ctx\.slots\.inject\("settings\.section"/, "没有注册 settings.section");
  assert.match(client, /name: "settings\.section"/);
  assert.match(client, /id: "dsh-purge"/, "分区 id 必须是 dsh-purge");
  assert.match(client, /order: 30/, "分区顺序固定为 30（排在内置插件、Agent 预设之后）");
  assert.match(client, /label: \(\) => t\("settings\.nav"\)/, "左栏标题必须走 locale");
  assert.match(client, /locale: NS/, "必须声明 locale 命名空间，渲染器才会注入 t");
});

test("客户端注入里带着设置页运行时", () => {
  const inject = pkg?.dsh?.client?.inject || [];
  assert.ok(
    inject.includes("@deepseek-ai/dsh-client-ui-settings"),
    "client.inject 必须包含 dsh-client-ui-settings，否则 settings.section 槽位不存在",
  );
});

test("设置页开关与服务端命名空间字段一一对应", () => {
  const fields = clientFields();
  assert.deepEqual(fields, [...NS_FIELDS], "客户端开关字段与服务端 NS_FIELDS 不一致");
});

test("settings.* 文案在 zh / en 两侧都有", () => {
  const zh = dictBody("zh");
  const en = dictBody("en");
  for (const key of usedLocaleKeys()) {
    assert.ok(zh.includes(`"${key}":`), `zh 缺少文案 ${key}`);
    assert.ok(en.includes(`"${key}":`), `en 缺少文案 ${key}`);
  }
});

test("客户端通过宿主设置通道写入，不自己造持久化", () => {
  // 写入必须走 configForms.get(namespace).set(field, value)，
  // 否则设置页的值和面板里的值会各写各的（单一写入者原则）。
  assert.match(client, /purgeSettingsForms\.get\("dsh-purge"\)/, "必须读宿主 dsh-purge 命名空间");
  assert.match(client, /await f\.set\(key, next\)/, "必须用宿主表单写字段");
  assert.match(client, /ctx\.inject\(\["configForms"\]/, "必须向宿主申请 configForms 服务");
});
