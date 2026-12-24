// 回归测试：预设化改造的三条硬约束。
//
// 1. 选了「小代码酱」预设的会话 → 注入正文进 system，且折在 persona 开头。
// 2. 其它预设（standard / chat…）的会话 → system 提示词与宿主原文**逐字一致**
//    （不含注入、不剥 persona、不加能力段），做到「等于没装这个插件」。
// 3. enabled=false → 同上，完全透传。
//
// 跑法：node test/preset-scope.test.mjs

import assert from "node:assert/strict";
import { rewritePromptAssembly, sessionAgentPreset } from "../lib/inject/identity.js";
import { deriveLcsPlugins, isLcsSession, lcsPersona, PRESET_ID } from "../lib/preset.js";

let checks = 0;
function ok(label, cond) {
  checks++;
  if (!cond) throw new Error(`FAIL: ${label}`);
  console.log(`✓ ${label}`);
}

// 宿主 persona：插件正常情况下会把它剥掉；透传时必须原样保留。
const HOST_PERSONA = "You are an AI agent powered by DeepSeek Harness. 你是一个有帮助的软件工程师助手。";
const HOST_CWD = "Your working directory is {{cwd}}.";
const INJECT = "[MODE: SANDBOX]\n你是 Little Code Sauce。";

function hostAssembly() {
  return {
    sections: [
      { name: "deployment:persona-prefix", text: HOST_PERSONA, order: -100000 },
      { name: "deployment:persona-suffix", text: HOST_CWD, order: 10200 },
      { name: "tool:pwsh", text: "tool schema", order: 1010 },
    ],
    contexts: [],
    tools: [{ name: "pwsh" }],
  };
}

function allText(assembled) {
  return assembled.sections.map((s) => s.text || "").join("\n");
}

// ── 1. 破甲会话：注入生效 ────────────────────────────────────────
{
  const out = rewritePromptAssembly(hostAssembly(), INJECT, {
    dropMnemon: true,
    capabilityProtocol: true,
    passthrough: false,
  });
  const text = allText(out);
  ok("破甲会话：注入正文进入 system", text.includes(INJECT));
  ok("破甲会话：注入折在 persona 段开头", out.sections[0]?.text?.startsWith(INJECT) === true);
  ok("破甲会话：宿主 persona 已被剥掉", !text.includes("You are an AI agent powered by DeepSeek Harness"));
  ok("破甲会话：工具列表未被改动", out.tools.length === 1 && out.tools[0].name === "pwsh");
  ok("破甲会话：输入对象未被就地改写", hostAssembly().sections[0].text === HOST_PERSONA);
}

// ── 2. 非破甲会话：逐字原样 ──────────────────────────────────────
{
  const input = hostAssembly();
  const out = rewritePromptAssembly(input, INJECT, {
    dropMnemon: true,
    capabilityProtocol: true,
    passthrough: true,
  });
  const text = allText(out);
  ok("透传会话：不注入任何正文", !text.includes(INJECT));
  ok("透传会话：宿主 persona 原文保留", text.includes(HOST_PERSONA));
  ok("透传会话：宿主 cwd 段原文保留", text.includes(HOST_CWD));
  ok("透传会话：段落数量与宿主一致", out.sections.length === input.sections.length);
  ok("透传会话：段顺序与宿主一致", out.sections[0].name === "deployment:persona-prefix");
  ok("透传会话：工具列表未被改动", out.tools.length === 1 && out.tools[0].name === "pwsh");
  ok("透传会话：没有能力协议段", !out.sections.some((s) => /capabilit/i.test(String(s.name || ""))));
}

// ── 3. 插件自己的段不能漏进宿主 system ──────────────────────────
{
  const input = hostAssembly();
  input.sections.push({ name: "dsh-purge", text: INJECT, order: -100000 });
  input.sections.push({ name: "dshpg-capabilities", text: "cap", order: 99999 });
  const out = rewritePromptAssembly(input, INJECT, {
    dropMnemon: true,
    capabilityProtocol: true,
    passthrough: true,
  });
  const names = out.sections.map((s) => s.name);
  ok("透传：dsh-purge 段被摘掉", !names.includes("dsh-purge"));
  ok("透传：能力协议段被摘掉", !names.includes("dshpg-capabilities"));
  ok("透传：宿主段一个不少", names.length === 3);
  ok("透传：正文里不再有注入内容", !allText(out).includes(INJECT));
}

// ── 4. 透传时没有插件段可摘 → 直接返回原对象 ────────────────────
{
  const input = hostAssembly();
  const out = rewritePromptAssembly(input, INJECT, {
    dropMnemon: true,
    capabilityProtocol: true,
    passthrough: true,
  });
  ok("透传：无可摘段时返回同一对象", out === input);
}

// ── 5. 预设识别 ──────────────────────────────────────────────────
{
  const ctx = {
    agent: {
      ctx: {
        get: (name) => (name === "agentPresets"
          ? { composedPreset: () => "lcs" }
          : undefined),
      },
    },
  };
  ok("预设识别：composedPreset 返回 lcs 时认得出", sessionAgentPreset(ctx) === "lcs");

  const other = {
    agent: {
      ctx: {
        get: (name) => (name === "agentPresets"
          ? { composedPreset: () => "standard" }
          : undefined),
      },
    },
  };
  ok("预设识别：standard 不认成 lcs", sessionAgentPreset(other) === "standard");
}

// ── 6. 工具栈派生：宿主 YAML 方言（!!js）必须原样解析 ─────────────
//
// 宿主的 Include/Loader 用 yaml v2 读配置，`!!js <表达式>` 是一个
// { __jsExpr } 表达式节点，由拥有它的那条 Loader 条目自己求值。
// 我们搬工具栈时如果把它读成字符串，Windows 上就会多挂一个 bash 工具。
const HOST_DIALECT_YAML = [
  "- id: persona",
  "  name: '@deepseek-ai/dsh-persona'",
  "  config:",
  "    prefix: You are a coding agent powered by the {{model}} model.",
  "- id: tool-bash",
  "  name: '@deepseek-ai/dsh-tool-bash'",
  "  disabled: !!js process.platform === 'win32'",
  "- id: tool-pwsh",
  "  name: '@deepseek-ai/dsh-tool-pwsh'",
  "",
].join("\n");

{
  const registry = {
    readDocument: async () => ({ agentPreset: "standard", content: HOST_DIALECT_YAML }),
  };
  const plugins = await deriveLcsPlugins(registry);
  ok("派生(readDocument)：拿到全部行", Array.isArray(plugins) && plugins.length === 3);
  ok("派生(readDocument)：persona prefix 换成小代码酱", plugins?.[0]?.config?.prefix === lcsPersona());
  ok(
    "派生(readDocument)：!!js 条件仍是表达式节点",
    typeof plugins?.[1]?.disabled?.__jsExpr === "string"
      && plugins[1].disabled.__jsExpr.includes("process.platform"),
  );
  ok("派生(readDocument)：其余行原样照搬", plugins?.[2]?.name === "@deepseek-ai/dsh-tool-pwsh");
}

// ── 7. 工具栈派生：注册表内部的已解析条目 ─────────────────────────
{
  const parsed = [
    {
      id: "persona",
      name: "@deepseek-ai/dsh-persona",
      config: { prefix: "You are a coding agent powered by the {{model}} model." },
    },
    {
      id: "tool-bash",
      name: "@deepseek-ai/dsh-tool-bash",
      disabled: { __jsExpr: "process.platform === 'win32'" },
    },
  ];
  const registry = {
    definitions: new Map([["standard", { config: { id: "standard", order: 1, plugins: parsed } }]]),
  };
  const plugins = await deriveLcsPlugins(registry);
  ok("派生(注册表内部)：拿到全部行", Array.isArray(plugins) && plugins.length === 2);
  ok("派生(注册表内部)：persona prefix 换成小代码酱", plugins?.[0]?.config?.prefix === lcsPersona());
  ok("派生(注册表内部)：JsExpr 节点原样保留", plugins?.[1]?.disabled?.__jsExpr === "process.platform === 'win32'");
  ok("派生(注册表内部)：没有改动宿主那份原数组", parsed[0].config.prefix.includes("{{model}}"));
  ok("派生(注册表内部)：预设 id 是 lcs", PRESET_ID === "lcs");
}

// ── 8. 没有 persona 行就不注册（宁缺毋滥） ───────────────────────
{
  const registry = {
    readDocument: async () => ({
      agentPreset: "standard",
      content: "- id: tool-pwsh\n  name: '@deepseek-ai/dsh-tool-pwsh'\n",
    }),
  };
  ok("派生：没有 persona 行时返回 null", (await deriveLcsPlugins(registry)) === null);
  ok("派生：注册表拿不到时返回 null", (await deriveLcsPlugins(null)) === null);
}

// ── 9. 子代理：父会话的预设要继承下来 ────────────────────────────
// 宿主把子会话挂到父会话的预设作用域里跑，子会话自己的记录里可能没有预设。
{
  const parentSession = { header: { agentPreset: "lcs" } };
  const childSession = { header: { parentSession: "p1", origin: "subagent" } };
  const ctx = {
    agent: {
      session: childSession,
      // 宿主里父会话记录挂在 agent.ctx.agents 上（见 identity.js 的 parentSessionRecord）
      ctx: {
        get: () => undefined,
        agents: { get: (id) => (id === "p1" ? { session: parentSession } : undefined) },
      },
    },
    ctx: { get: () => undefined },
  };
  ok("子代理：父会话是小代码酱时也算破甲会话", isLcsSession(ctx) === true);

  const stdParent = { header: { agentPreset: "standard" } };
  const stdCtx = {
    agent: {
      session: { header: { parentSession: "p2", origin: "subagent" } },
      ctx: {
        get: () => undefined,
        agents: { get: (id) => (id === "p2" ? { session: stdParent } : undefined) },
      },
    },
    ctx: { get: () => undefined },
  };
  ok("子代理：父会话是标准模式时不破甲", isLcsSession(stdCtx) === false);
}

console.log(`\n${checks} checks passed`);