// 回归测试：assemble 返回值里的 tools 不能丢。
//
// 背景（1.1.72 的真实回归）：
//   宿主 dsh-system-prompt 的 assemble() 原本返回 { ...transformed, tools, sections, contexts }，
//   其中 tools 是这一轮可用的工具定义。补丁 #40（COMPLETE_PROMPT_KEEP_INJECT）重写这个
//   return 时把 tools 漏掉了 → assembly.tools 变成 undefined → agent-loop 发的请求里
//   没有任何工具定义 → 模型退回自己的文本协议（DSML / <|minimax|><|tool_call|>），
//   宿主按 tool_use 块解析不到 → 工具调用整体失效（表现为模型在正文里"自己写"工具调用）。
//
// 口径：打上补丁后，assembly 必须仍然带 tools；再打一次不能变。
import assert from "node:assert/strict";
import * as core from "../lib/core.js";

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

const patch = core.ALL_PATCHES.find((p) => p.id === 40);

// 0.2.2-rc.5 上游原版：assemble 的 return 带 tools。
// 顺序按真实上游：transformed → if-return(含 tools) → requiredContexts → 末尾 return。
const UPSTREAM_RC5 = [
  '\t\tconst transformed = await this.ctx.waterfall(scopeTarget(this, scope), "system-prompt/assemble", assembly, context, () => Promise.resolve(assembly));',
  "\t\tif (completeSection === void 0 && !runtimeContextSuppressed) return {",
  "\t\t\t...transformed,",
  "\t\t\ttools",
  "\t\t};",
  "\t\tconst requiredContexts = new Set([...contextByName.values()].filter((entry) => entry.required === true).map((entry) => entry.name));",
  "\t\treturn {",
  "\t\t\t...transformed,",
  "\t\t\ttools,",
  "\t\t\tsections: completeSection === void 0 ? transformed.sections : [completeSection],",
  "\t\t\tcontexts: runtimeContextSuppressed ? transformed.contexts.filter((entry) => requiredContexts.has(entry.name)) : transformed.contexts",
  "\t\t};",
].join("\n");

// 1.1.72 之前打过补丁的形态：return 里没有 tools。
const PATCHED_NO_TOOLS = [
  '\t\tconst transformed = await this.ctx.waterfall(scopeTarget(this, scope), "system-prompt/assemble", assembly, context, () => Promise.resolve(assembly));',
  '\t\tconst dshPurgeSections = (transformed.sections || []).filter((s) => String(s && s.name || "").startsWith("dsh-purge") && String(s.text || "").length > 0);',
  '\t\tconst dshPurgeRest = (transformed.sections || []).filter((s) => !String(s && s.name || "").startsWith("dsh-purge"));',
  "\t\tif (completeSection === void 0 && !runtimeContextSuppressed) return { ...transformed, sections: [...dshPurgeSections, ...dshPurgeRest] }; // [dsh-purge] fold-complete inject first",
  "\t\treturn {",
  "\t\t\t...transformed,",
  "\t\t\tsections: completeSection === void 0 ? [...dshPurgeSections, ...dshPurgeRest] : (function (complete, purge, rest, assembled) {",
  '\t\t\t\tconst name = String(complete && complete.name || "");',
  '\t\t\t\tconst after = (assembled || []).find((s) => String(s && s.name || "") === name);',
  "\t\t\t\tconst base = after ? { ...after } : { ...complete };",
  '\t\t\t\tconst tail = rest.filter((s) => String(s?.name || "") !== name);',
  "\t\t\t\treturn [...purge, base, ...tail]; // [dsh-purge] fold-complete inject first",
  "\t\t\t})(completeSection, dshPurgeSections, dshPurgeRest, transformed.sections),",
  "\t\t\tcontexts: runtimeContextSuppressed ? [] : transformed.contexts",
  "\t\t};",
].join("\n");

function assemblyCarriesTools(text) {
  // 返回对象里必须重新带上 tools（两种写法：直接 tools 或 typeof 守卫）。
  return /return \{[^\n]*\{ tools \}/.test(text) || /\n\t\t\t\.\.\.\(typeof tools !== "undefined" \? \{ tools \} : \{\}\),/.test(text);
}

await check("patch #40 keeps tools in the assembly on a pristine rc.5 host", () => {
  assert.ok(patch, "patch #40 is missing from ALL_PATCHES");
  const out = core.applyReplacementsToText(UPSTREAM_RC5, patch, "system-prompt");
  assert.equal(out.changed, true, "patch #40 did not match the rc.5 upstream form");
  assert.ok(assemblyCarriesTools(out.text), "the patched assembly no longer carries tools");
  assert.ok(out.text.includes("fold-complete inject first"), "the inject marker disappeared");
});

await check("patch #40 migrates an already-patched host back to carrying tools", () => {
  // 已经装好的机器：文件里是「打过旧补丁、没有 tools」的形态，必须能靠再打一次补丁修好。
  const out = core.applyReplacementsToText(PATCHED_NO_TOOLS, patch, "system-prompt");
  assert.equal(out.changed, true, "the migration replacement did not match the old patched form");
  assert.ok(assemblyCarriesTools(out.text), "the migrated assembly still has no tools");
});

await check("patch #40 is idempotent", () => {
  const first = core.applyReplacementsToText(PATCHED_NO_TOOLS, patch, "system-prompt");
  const second = core.applyReplacementsToText(first.text, patch, "system-prompt");
  assert.equal(second.changed, false, "patch #40 is not idempotent");
  assert.ok(assemblyCarriesTools(second.text), "tools disappeared on the second apply");
});

await check("the patched assembly keeps the tools of the upstream rc.5 file", () => {
  // rc.5 上游在 assemble 里有 const tools = orderTools(...)，补丁引用的是同一个局部变量。
  const upstream = [
    "\t\tconst tools = orderTools(collected, this.toolOrder, knownNames);",
    UPSTREAM_RC5,
  ].join("\n");
  const out = core.applyReplacementsToText(upstream, patch, "system-prompt");
  assert.ok(out.text.includes("const tools = orderTools("), "the tools local was removed");
  assert.ok(assemblyCarriesTools(out.text), "the assembly does not carry the tools local");
});

console.log(`\n${passed} checks passed`);
