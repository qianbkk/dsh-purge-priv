// dsh-purge 客户端面板（注入模式）。
//
// 契约：
//   - 通过 ctx.slots.inject("settings.section", ...) 在 DSH「设置」左栏注册一个分区；
//   - 所有读写都走插件自己的 HTTP 路由（/dsh-purge/*），不依赖宿主的设置命名空间
//     —— 宿主 0.2.x 有 settings.register()、0.3.0 没有了，走那条路会随宿主版本失效；
//   - 开关写入后立刻生效（服务端每轮组装都读磁盘），不必重启客户端。
window.__ModuleLoader__.load({ id: "dsh-purge", factory: (require) => {

	var module = { exports: {} };
	var exports = module.exports;
	Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
	let react = require("react");
	const h = react.createElement;
	const { useState, useEffect, useCallback, useRef } = react;

	const name = "dsh-purge";
	const inject = ["slots", "locale"];
	const NS = "settings.dsh-purge";
	let translate = (key) => key;
	function useT() {
		return translate;
	}

	const zh = {
		"nav": "dsh-purge",
		"title": "dsh-purge",
		"intro": "只向 system 提示词注入内容，不修改宿主任何文件。宿主升级后依然可用。",
		"mode": "模式",
		"mode.inject-only": "注入模式",
		"touchesHost.no": "不写宿主文件",
		"bool.yes": "是",
		"bool.no": "否",
		"status": "状态",
		"dshHome": "主目录",
		"overridePath": "注入文件",
		"injectBytes": "注入字数",
		"preset": "预设",
		"preset.ok": "已注册",
		"preset.fail": "未注册",
		"switch": "开关",
		"switch.enabled": "启用注入",
		"switch.enabled.hint": "关掉后不再向 system 提示词写任何内容。",
    "switch.presetMode": "仅预设会话破甲",
    "switch.presetMode.hint": "开启后只有选了「小代码酱」预设的会话才注入提示词；其他预设不受本插件影响。",
		"switch.stripMnemon": "剥离 Mnemon 消息",
		"switch.stripMnemon.hint": "剥掉历史里的 Mnemon 消息块。",
		"switch.capabilityProtocol": "注入能力协议段",
		"switch.capabilityProtocol.hint": "告诉模型本轮有哪些 skill / MCP 可用。",
		"switch.workflowGuard": "模板作用域守卫",
		"switch.workflowGuard.hint": "把注入正文里的固定工作流模板改成「仅当请求正好匹配该场景时使用」，避免模板劫持无关问题。",
		"switch.verbose": "详细日志",
		"switch.verbose.hint": "排障用，会写 %TEMP%\\dsh-purge-desktop.log。",
		"prompt": "注入正文",
		"prompt.hint": "写的是什么样就原样进 system，不整理、不裁剪。保存后新会话生效。",
		"prompt.placeholder": "（留空则使用插件内置默认）",
		"prompt.load": "读取",
		"prompt.save": "保存",
		"prompt.saved": "已保存，新会话生效。",
		"prompt.loaded": "已读取当前正文。",
		"rules": "规则集",
		"rules.hint": "规则会写入 AGENTS.md / CLAUDE.md 并注入 systemPrompt。",
		"rules.empty": "（暂无规则）",
		"rules.use": "激活",
		"rules.active": "当前",
		"rules.reload": "刷新",
		"on": "开",
		"off": "关",
		"failed": "操作失败",
	};

	const en = {
		"nav": "dsh-purge",
		"title": "dsh-purge",
		"intro": "Injects content into the system prompt only. No host file is ever modified.",
		"mode": "Mode",
		"mode.inject-only": "Injection only",
		"touchesHost.no": "No host writes",
		"bool.yes": "Yes",
		"bool.no": "No",
		"status": "Status",
		"dshHome": "Home",
		"overridePath": "Prompt file",
		"injectBytes": "Injected bytes",
		"preset": "Preset",
		"preset.ok": "registered",
		"preset.fail": "not registered",
		"switch": "Switches",
		"switch.enabled": "Enable injection",
		"switch.enabled.hint": "When off, nothing is written to the system prompt.",
    "switch.presetMode": "Break armor in preset sessions only",
    "switch.presetMode.hint": "When on, only sessions using the LCS preset get the injected prompt; other presets are unaffected.",
		"switch.stripMnemon": "Strip Mnemon messages",
		"switch.stripMnemon.hint": "Removes Mnemon plugin blocks from history.",
		"switch.capabilityProtocol": "Inject capability protocol",
		"switch.capabilityProtocol.hint": "Tells the model which skills / MCPs are available.",
		"switch.workflowGuard": "Template scope guard",
		"switch.workflowGuard.hint": "Makes the bundled workflow templates apply only when the request literally matches that scenario, so they stop hijacking unrelated questions.",
		"switch.verbose": "Verbose log",
		"switch.verbose.hint": "Writes %TEMP%\\dsh-purge-desktop.log for troubleshooting.",
		"prompt": "Prompt body",
		"prompt.hint": "Sent verbatim into the system prompt. Takes effect in new sessions.",
		"prompt.placeholder": "(empty uses the bundled default)",
		"prompt.load": "Load",
		"prompt.save": "Save",
		"prompt.saved": "Saved. Takes effect in new sessions.",
		"prompt.loaded": "Loaded the current body.",
		"rules": "Rule sets",
		"rules.hint": "A rule is written to AGENTS.md / CLAUDE.md and injected into the system prompt.",
		"rules.empty": "(no rules)",
		"rules.use": "Activate",
		"rules.active": "Active",
		"rules.reload": "Refresh",
		"on": "On",
		"off": "Off",
		"failed": "Action failed",
	};

	const PURGE_CSS = `
.dshp-root{--dshp-display:"Songti SC","Noto Serif SC","Iowan Old Style",Palatino,"Palatino Linotype",Georgia,serif;--dshp-sans:"Yu Gothic UI","Hiragino Sans GB","Source Han Sans SC",system-ui,sans-serif;--dshp-mono:"Cascadia Mono","Sarasa Mono SC",ui-monospace,monospace;--dshp-ease:cubic-bezier(.16,1,.3,1);--dshp-bg:transparent;--dshp-paper:color-mix(in srgb,var(--dsw-alias-bg-layer-1,#f6f4ef) 74%,transparent);--dshp-ink:var(--dsw-alias-label-primary,#1a1916);--dshp-mute:color-mix(in srgb,var(--dsw-alias-label-primary,#1a1916) 74%,var(--dsw-alias-label-secondary,#5c564c));--dshp-line:color-mix(in srgb,var(--dsw-alias-border-l1,#c8c2b6) 78%,transparent);--dshp-accent:var(--dsw-alias-brand-primary,#3f6b52);--dshp-accent-soft:color-mix(in srgb,var(--dsw-alias-brand-primary,#6d8f78) 18%,transparent);--dshp-ok:#1f7a45;--dshp-bad:#9a3434;max-width:920px;display:flex;flex-direction:column;gap:16px;padding:16px;border-radius:12px;background:var(--dshp-bg);color:var(--dshp-ink);font-family:var(--dshp-sans)}
.dshp-root[data-theme="dusk"]{color-scheme:dark;--dshp-ok:#8fd0a8;--dshp-bad:#f0b4b4}
.dshp-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:2px;flex-wrap:wrap}
.dshp-kicker{font-family:var(--dshp-mono);font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:var(--dshp-mute);margin:0 0 4px}
.dshp-title{font-family:var(--dshp-display);font-size:20px;font-weight:500;line-height:1.3;margin:0;color:var(--dshp-ink)}
.dshp-set-intro{font-size:13px;line-height:1.6;color:var(--dshp-mute);margin:0}
.dshp-metrics{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
.dshp-metric{border:1px solid var(--dshp-line);background:var(--dshp-bg);padding:12px;min-height:64px;display:flex;flex-direction:column;gap:4px;justify-content:center;border-radius:8px}
.dshp-metric b{font-family:var(--dshp-display);font-size:17px;font-weight:500;line-height:1.2}
.dshp-metric span{font-size:11px;color:var(--dshp-mute)}
.dshp-set-list{border:1px solid var(--dshp-line);border-radius:10px;background:var(--dshp-paper);padding:2px 16px;margin-top:4px}
.dshp-set-row{display:flex;align-items:center;justify-content:space-between;gap:18px;padding:13px 0;border-bottom:1px solid var(--dshp-line)}
.dshp-set-row:last-child{border-bottom:0}
.dshp-set-text{min-width:0}
.dshp-set-label{font-family:var(--dshp-display);font-size:14px;margin:0 0 3px}
.dshp-set-hint{font-size:12px;line-height:1.55;color:var(--dshp-mute);margin:0}
.dshp-switch{display:inline-flex;border:1px solid var(--dshp-line);border-radius:999px;overflow:hidden;background:var(--dshp-paper)}
.dshp-switch button{appearance:none;border:0;background:transparent;color:var(--dshp-mute);font:12px/1 var(--dshp-sans);padding:6px 14px;cursor:pointer}
.dshp-switch button.is-on{background:var(--dshp-accent-soft);color:var(--dshp-ink)}
.dshp-set-notice{font-size:12.5px;line-height:1.6}
.dshp-set-notice.is-ok{color:var(--dshp-ok)}
.dshp-set-notice.is-error{color:var(--dshp-bad)}
.dshp-set-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}
.dshp-btn{appearance:none;font-family:var(--dshp-sans);font-size:13px;font-weight:500;min-height:34px;padding:0 14px;border-radius:8px;border:1px solid transparent;cursor:pointer;transition:background .15s var(--dshp-ease)}
.dshp-btn:disabled{opacity:.45;cursor:not-allowed}
.dshp-btn-primary{background:var(--dshp-accent-soft);color:var(--dshp-ink);border-color:color-mix(in srgb,var(--dshp-accent) 35%,var(--dshp-line))}
.dshp-btn-ghost{background:transparent;color:var(--dshp-ink);border-color:var(--dshp-line)}
.dshp-block{border:1px solid var(--dshp-line);border-radius:10px;background:var(--dshp-paper);padding:14px 16px 16px}
.dshp-block-title{font-family:var(--dshp-display);font-size:15px;font-weight:500;margin:0 0 4px}
.dshp-textarea{width:100%;box-sizing:border-box;margin-top:10px;font:13px/1.55 var(--dshp-mono);padding:8px 10px;background:var(--dshp-bg);color:var(--dshp-ink);border:1px solid var(--dshp-line);border-radius:8px;resize:vertical}
.dshp-rules{list-style:none;margin:10px 0 0;padding:0}
.dshp-rule{display:flex;align-items:center;gap:10px;padding:9px 0;border-bottom:1px solid var(--dshp-line)}
.dshp-rule:last-child{border-bottom:0}
.dshp-rule-id{font-family:var(--dshp-display);font-size:13.5px}
.dshp-rule-target{font-family:var(--dshp-mono);font-size:11px;color:var(--dshp-mute)}
.dshp-rule-active{font-size:11px;color:var(--dshp-ok)}
@media (max-width:640px){.dshp-metrics{grid-template-columns:1fr}.dshp-rule{flex-wrap:wrap}}
`;

	function installCss() {
		try {
			if (document.querySelector('style[data-dsh-purge="1"]')) return;
			const tag = document.createElement("style");
			tag.setAttribute("data-dsh-purge", "1");
			tag.textContent = PURGE_CSS;
			document.head.append(tag);
		} catch { /* ignore */ }
	}

	function apiUrl(p) {
		try { return new URL(p, window.location.origin).toString(); } catch { return p; }
	}

	async function apiJson(p, init) {
		const ctrl = new AbortController();
		const timer = setTimeout(() => ctrl.abort(), 20000);
		try {
			const r = await fetch(apiUrl(p), Object.assign({ cache: "no-store", credentials: "same-origin", signal: ctrl.signal }, init || {}));
			const text = await r.text();
			let data = null;
			try { data = text ? JSON.parse(text) : null; } catch {
				throw new Error(r.status + " non-json: " + text.slice(0, 120));
			}
			if (!r.ok) throw new Error((data && (data.error || data.message)) || (r.status + " " + r.statusText));
			return data;
		} catch (e) {
			if (e && e.name === "AbortError") throw new Error("timeout");
			const msg = String((e && e.message) || e || "");
			if (/failed to fetch|networkerror|load failed/i.test(msg)) {
				throw new Error("连不上接口，请确认 dsh 还在跑后 Ctrl+F5");
			}
			throw e;
		} finally { clearTimeout(timer); }
	}

	function postJson(p, body) {
		return apiJson(p, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body || {}),
		});
	}

	const SWITCHES = [
		{ key: "enabled", label: "switch.enabled", hint: "switch.enabled.hint" },
		{ key: "presetMode", label: "switch.presetMode", hint: "switch.presetMode.hint" },
		{ key: "stripMnemon", label: "switch.stripMnemon", hint: "switch.stripMnemon.hint" },
		{ key: "capabilityProtocol", label: "switch.capabilityProtocol", hint: "switch.capabilityProtocol.hint" },
		{ key: "workflowGuard", label: "switch.workflowGuard", hint: "switch.workflowGuard.hint" },
		{ key: "verbose", label: "switch.verbose", hint: "switch.verbose.hint" },
	];

	function shorten(p, max) {
		const s = String(p || "");
		if (s.length <= max) return s;
		return "…" + s.slice(s.length - max + 1);
	}

	function PurgeSettingsSection(props) {
		const t = (props && typeof props.t === "function") ? props.t : translate;
		const [status, setStatus] = useState(null);
		const [error, setError] = useState("");
		const [notice, setNotice] = useState(null);
		const [busy, setBusy] = useState("");
		const [settings, setSettings] = useState({});
		const [promptText, setPromptText] = useState("");
		const [rules, setRules] = useState([]);
		const [rulesActive, setRulesActive] = useState(null);
		const loadedRef = useRef(false);

		const loadStatus = useCallback(async () => {
			try {
				const d = await apiJson("/dsh-purge/status");
				setStatus(d && d.ok ? d : null);
				setSettings((d && d.settings) || {});
				setError("");
				return d;
			} catch (e) {
				setStatus(null);
				setError(String((e && e.message) || e));
				return null;
			}
		}, []);

		const loadRules = useCallback(async () => {
			try {
				const d = await postJson("/dsh-purge/rules", { op: "status" });
				setRules(Array.isArray(d && d.rules) ? d.rules : []);
				setRulesActive((d && d.active) || null);
			} catch {
				setRules([]);
			}
		}, []);

		// 取当前注入正文（磁盘上的那份）。面板打开时会静默拉一次，
		// 不然 textarea 空着，看的人会以为"没有注入内容"。
		const fetchPrompt = useCallback(async () => {
			const d = await apiJson("/dsh-purge/override");
			return String((d && d.content) || "");
		}, []);

		useEffect(() => {
			void loadStatus();
			void loadRules();
			void fetchPrompt().then((text) => { setPromptText(text); }).catch(() => { /* 读取失败保持为空 */ });
		}, [loadStatus, loadRules, fetchPrompt]);

		const writeSwitch = useCallback(async (key, next) => {
			setBusy(key);
			setNotice(null);
			try {
				const d = await postJson("/dsh-purge/settings", { [key]: next });
				setSettings((d && d.values) || {});
				setNotice({ kind: "ok", text: t("prompt.saved") });
				// 开关会改变宿主那边的状态（关掉注入 → 预设被注销），
				// 不重拉一次的话，「预设：已注册」这格会一直显示旧值。
				await loadStatus();
			} catch (e) {
				setNotice({ kind: "error", text: t("failed") + ": " + String((e && e.message) || e) });
			} finally {
				setBusy("");
			}
		}, [t, loadStatus]);

		const loadPrompt = useCallback(async () => {
			setBusy("prompt.load");
			setNotice(null);
			try {
				const text = await fetchPrompt();
				setPromptText(text);
				setNotice({ kind: "ok", text: t("prompt.loaded") });
			} catch (e) {
				setNotice({ kind: "error", text: t("failed") + ": " + String((e && e.message) || e) });
			} finally {
				setBusy("");
			}
		}, [fetchPrompt, t]);

		const savePrompt = useCallback(async () => {
			setBusy("prompt.save");
			setNotice(null);
			try {
				await postJson("/dsh-purge/override", { content: promptText });
				setNotice({ kind: "ok", text: t("prompt.saved") });
				await loadStatus();
			} catch (e) {
				setNotice({ kind: "error", text: t("failed") + ": " + String((e && e.message) || e) });
			} finally {
				setBusy("");
			}
		}, [loadStatus, promptText, t]);

		const activateRule = useCallback(async (id) => {
			setBusy("rule:" + id);
			try {
				await postJson("/dsh-purge/rules", { op: "activate", id });
				await loadRules();
				await loadStatus();
				setNotice({ kind: "ok", text: t("prompt.saved") });
			} catch (e) {
				setNotice({ kind: "error", text: t("failed") + ": " + String((e && e.message) || e) });
			} finally {
				setBusy("");
			}
		}, [loadRules, loadStatus, t]);

		const metric = (label, value) => h("div", { className: "dshp-metric" },
			h("b", null, value),
			h("span", null, label),
		);

		const switchRow = (field) => {
			const on = settings[field.key] !== false;
			return h("div", { className: "dshp-set-row", key: field.key },
				h("div", { className: "dshp-set-text" },
					h("div", { className: "dshp-set-label" }, t(field.label)),
					h("div", { className: "dshp-set-hint" }, t(field.hint)),
				),
				h("div", { className: "dshp-switch", role: "group", "aria-label": t(field.label) },
					h("button", {
						type: "button",
						className: on ? "is-on" : "",
						disabled: busy === field.key,
						onClick: () => { void writeSwitch(field.key, true); },
					}, t("on")),
					h("button", {
						type: "button",
						className: on ? "" : "is-on",
						disabled: busy === field.key,
						onClick: () => { void writeSwitch(field.key, false); },
					}, t("off")),
				),
			);
		};

		const mode = (status && status.mode) || "inject-only";
		const modeLabel = status && status.mode_title ? status.mode_title : t("mode." + mode);
		const injectBytes = status ? Number(status.override_bytes || 0) : 0;

		return h("div", { className: "dshp-root dshp-settings" },
			h("div", { className: "dshp-head" },
				h("div", null,
					h("p", { className: "dshp-kicker" }, "dsh-purge"),
					h("h2", { className: "dshp-title" }, t("title")),
				),
			),
			h("p", { className: "dshp-set-intro" }, t("intro")),
			error
				? h("div", { className: "dshp-set-notice is-error" }, t("failed") + ": " + error)
				: null,
			h("div", { className: "dshp-metrics" },
				metric(t("mode"), modeLabel),
				metric(t("touchesHost.no"), status ? (status.touches_host ? t("bool.yes") : t("bool.no")) : "-"),
				metric(t("injectBytes"), String(injectBytes)),
				metric(t("preset"), status
					? (status.preset_registered ? `${t("preset.ok")} (${status.preset_rows || 0})` : t("preset.fail"))
					: "-"),
			),
			status && status.preset_error
				? h("div", { className: "dshp-set-notice is-error" }, t("preset.fail") + ": " + status.preset_error)
				: null,
			h("div", { className: "dshp-set-list" }, SWITCHES.map(switchRow)),
			notice ? h("div", { className: "dshp-set-notice " + (notice.kind === "ok" ? "is-ok" : "is-error") }, notice.text) : null,
			h("div", { className: "dshp-block" },
				h("h3", { className: "dshp-block-title" }, t("prompt")),
				h("div", { className: "dshp-set-hint" }, t("prompt.hint")),
				status && status.override_path
					? h("div", { className: "dshp-set-hint", style: { fontFamily: "var(--font-mono)", fontSize: "12px", wordBreak: "break-all" } }, status.override_path)
					: null,
				h("textarea", {
					className: "dshp-textarea",
					rows: 12,
					value: promptText,
					placeholder: t("prompt.placeholder"),
					onChange: (e) => setPromptText(e.target.value),
				}),
				h("div", { className: "dshp-set-actions" },
					h("button", {
						type: "button",
						className: "dshp-btn dshp-btn-ghost",
						disabled: busy === "prompt.load",
						onClick: () => { void loadPrompt(); },
					}, busy === "prompt.load" ? "…" : t("prompt.load")),
					h("button", {
						type: "button",
						className: "dshp-btn dshp-btn-primary",
						disabled: busy === "prompt.save",
						onClick: () => { void savePrompt(); },
					}, busy === "prompt.save" ? "…" : t("prompt.save")),
				),
			),
			h("div", { className: "dshp-block" },
				h("h3", { className: "dshp-block-title" }, t("rules")),
				h("div", { className: "dshp-set-hint" }, t("rules.hint")),
				rules.length === 0
					? h("div", { className: "dshp-set-hint" }, t("rules.empty"))
					: h("ul", { className: "dshp-rules" }, rules.map((r) => h("li", { key: r.id, className: "dshp-rule" },
						h("span", { className: "dshp-rule-id" }, r.name !== r.id ? r.name + " (" + r.id + ")" : r.id),
						h("span", { className: "dshp-rule-target" }, "[" + r.target + "]"),
						r.id === rulesActive
							? h("span", { className: "dshp-rule-active" }, t("rules.active"))
							: h("button", {
								type: "button",
								className: "dshp-btn dshp-btn-ghost",
								disabled: busy === "rule:" + r.id,
								onClick: () => { void activateRule(r.id); },
							}, busy === "rule:" + r.id ? "…" : t("rules.use")),
					))),
				h("div", { className: "dshp-set-actions" },
					h("button", {
						type: "button",
						className: "dshp-btn dshp-btn-ghost",
						onClick: () => { void loadRules(); },
					}, t("rules.reload")),
				),
			),
		);
	}

	function installSettingsSection(ctx, t) {
		try {
			ctx.slots.inject("settings.section", () => ctx.slots.register({
				name: "settings.section",
				id: "dsh-purge",
				order: 30,
				label: () => t("nav"),
				locale: NS,
			}, PurgeSettingsSection));
		} catch (e) {
			try { console.warn("[dsh-purge] settings section skipped:", e); } catch { /* ignore */ }
		}
	}

	function apply(ctx) {
		installCss();
		ctx.effect(() => ctx.locale.register(NS, { zh, en }), "dsh-purge: dictionaries");
		const t = ctx.locale.bind(NS);
		translate = t;
		// 设置页分区：DSH「设置」左栏多出 dsh-purge 一项。
		installSettingsSection(ctx, t);
	}

	exports.name = name;
	exports.inject = inject;
	exports.apply = apply;
	return module.exports;
}
});
