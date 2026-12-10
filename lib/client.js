// dsh-suggest-replies — browser half, hand-written in the dsh client-bundle format.
//
// Model-written suggested replies: after a Turn settles, the closing answer and
// the human's previous message go to this plugin's Host route, which asks the
// session's own model for 1–3 concrete next messages. The chips appear above
// the composer when the answer arrives; a click fills the composer draft and
// Cmd/Ctrl-click sends it.
//
// Two deliberate choices:
//   * no local heuristic layer — a guessed "continue" chip is rarely worth a
//     click and would hide a broken model route behind a plausible-looking row;
//   * the request lives in component state, not in a module-level store. An
//     earlier build cached results outside React and relied on a module-level
//     emitter to re-render; after client reloads the emitter and the mounted
//     component could end up in different module instances, so a successful
//     result never reached the row. Component state cannot drift like that.
window.__ModuleLoader__.load({
	id: "dsh-suggest-replies",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const react = require("react");

		const NS = "dshSuggest";
		const ENDPOINT = "/plugin/suggest-replies/suggest";
		const DEBUG_ENDPOINT = "/plugin/suggest-replies/debug";
		const MAX_SUGGESTIONS = 3;
		const CACHE_LIMIT = 100;
		const RETRY_DELAY_MS = 1500;
		const DISMISS_STORAGE_KEY = "dsh-suggest-replies:dismissed";
		const EMPTY_ANSWER = '{"seq":-1,"busy":false,"provider":"","model":"","text":""}';

		const zh = {
			"dock.label": "回复建议",
			"dock.dismiss": "不显示这条回复的建议",
			"dock.hint": "点击填入输入框，⌘/Ctrl 点击直接发送"
		};
		const en = {
			"dock.label": "Suggested replies",
			"dock.dismiss": "Hide suggestions for this reply",
			"dock.hint": "Click to fill the composer, Cmd/Ctrl-click to send"
		};

		// ── answer-keyed memo, in-flight de-duplication, dismissals ─────────

		const settled = new Map(); // key -> suggestions
		const failed = new Set(); // key -> gave up
		const inflight = new Map(); // key -> Promise<suggestions | null>
		const dismissals = new Map(); // sessionId -> seq

		function keyOf(sessionId, seq) {
			return String(sessionId) + "#" + String(seq);
		}

		function cachedSuggestions(sessionId, seq) {
			const items = settled.get(keyOf(sessionId, seq));
			return Array.isArray(items) ? items : null;
		}

		function remember(key, items) {
			settled.set(key, items);
			while (settled.size > CACHE_LIMIT) {
				const oldest = settled.keys().next().value;
				settled.delete(oldest);
			}
		}

		function dismissedSeq(sessionId) {
			const seq = dismissals.get(sessionId);
			return typeof seq === "number" ? seq : -1;
		}

		function dismiss(sessionId, seq) {
			dismissals.set(sessionId, seq);
			saveDismissals();
		}

		function loadDismissals() {
			if (typeof localStorage === "undefined") return;
			try {
				const raw = localStorage.getItem(DISMISS_STORAGE_KEY);
				if (raw === null) return;
				const parsed = JSON.parse(raw);
				if (parsed === null || typeof parsed !== "object") return;
				for (const [sessionId, seq] of Object.entries(parsed)) {
					if (typeof seq === "number" && Number.isFinite(seq)) dismissals.set(sessionId, seq);
				}
			} catch (_error) {}
		}

		function saveDismissals() {
			if (typeof localStorage === "undefined") return;
			try {
				const plain = {};
				let count = 0;
				for (const [sessionId, seq] of dismissals) {
					if (count >= 50) break;
					plain[sessionId] = seq;
					count += 1;
				}
				localStorage.setItem(DISMISS_STORAGE_KEY, JSON.stringify(plain));
			} catch (_error) {}
		}

		// ── language (only the prompt language; the UI copy follows the locale) ─

		function detectLanguage() {
			try {
				const raw =
					(typeof document !== "undefined" && document.documentElement?.lang) ||
					(typeof navigator !== "undefined" && navigator.language) ||
					"";
				return /^zh\b|^zh-|^zh_/i.test(String(raw)) ? "zh" : "en";
			} catch (_error) {
				return "en";
			}
		}

		let language = detectLanguage();

		function langOf() {
			return language;
		}

		function setLanguage(next) {
			language = /^zh/i.test(String(next ?? "")) ? "zh" : "en";
		}

		// ── debug report (Host NDJSON sink; the row itself stays silent) ────

		let lastReport = "";

		function reportDebug(payload) {
			if (typeof fetch !== "function") return;
			const body = JSON.stringify(payload);
			if (body === lastReport) return;
			lastReport = body;
			try {
				fetch(DEBUG_ENDPOINT, {
					method: "POST",
					headers: { "content-type": "application/json" },
					credentials: "same-origin",
					body
				}).catch(() => {});
			} catch (_error) {}
		}

		// ── Host request ────────────────────────────────────────────────────

		function postSuggestions(sessionId, seq, answer, question, lang, route) {
			const controller = typeof AbortController === "function" ? new AbortController() : null;
			return fetch(ENDPOINT, {
				method: "POST",
				headers: { "content-type": "application/json" },
				credentials: "same-origin",
				body: JSON.stringify({
					sessionId,
					seq,
					answer,
					question,
					lang,
					provider: route === null ? "" : route.provider,
					model: route === null ? "" : route.model
				}),
				...(controller === null ? {} : { signal: controller.signal })
			})
				.then(async (response) => {
					let data = null;
					try {
						data = await response.json();
					} catch (_error) {}
					if (response.ok !== true) {
						const reason =
							data !== null && typeof data === "object" && typeof data.code === "string"
								? data.code
								: "HTTP " + response.status;
						throw new Error(reason);
					}
					return data;
				})
				.then((data) => {
					if (data === null || typeof data !== "object" || data.ok !== true) return null;
					const items = Array.isArray(data.suggestions) ? data.suggestions : [];
					const clean = items
						.filter(
							(item) =>
								item !== null &&
								typeof item === "object" &&
								typeof item.label === "string" &&
								typeof item.prompt === "string" &&
								item.prompt.trim() !== ""
						)
						.slice(0, MAX_SUGGESTIONS)
						.map((item, index) => ({
							id: "suggestion-" + index,
							label: String(item.label).slice(0, 40),
							prompt: String(item.prompt).trim()
						}));
					return clean.length === 0 ? null : clean;
				});
		}

		/**
		 * Suggestions for one answer: memo, one shared in-flight promise, and a
		 * single silent retry so a timeout or a transient model error heals itself.
		 * @returns Promise resolved with suggestions or null.
		 */
		function requestSuggestions(sessionId, seq, answer, question, lang, route) {
			const key = keyOf(sessionId, seq);
			const memo = cachedSuggestions(sessionId, seq);
			if (memo !== null) return Promise.resolve(memo);
			if (failed.has(key)) return Promise.resolve(null);
			const running = inflight.get(key);
			if (running !== undefined) return running;

			const promise = (async () => {
				for (let attempt = 0; attempt < 2; attempt += 1) {
					if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
					if (typeof fetch !== "function") return null;
					try {
						const items = await postSuggestions(sessionId, seq, answer, question, lang, route ?? null);
						if (items === null) {
							reportDebug({ event: "empty", sessionId, seq });
							failed.add(key);
							return null;
						}
						remember(key, items);
						reportDebug({ event: "received", sessionId, seq, items: items.length });
						return items;
					} catch (error) {
						const reason = String(error?.message ?? error);
						reportDebug({ event: "request-failed", sessionId, seq, reason, attempt });
						if (typeof console !== "undefined" && typeof console.warn === "function") {
							console.warn("[dsh-suggest-replies] suggestion request failed: " + reason);
						}
					}
				}
				failed.add(key);
				return null;
			})();

			inflight.set(key, promise);
			promise.then(
				() => inflight.delete(key),
				() => inflight.delete(key)
			);
			return promise;
		}

		// ── reading the chat snapshot ───────────────────────────────────────

		/**
		 * Newest settled Turn's closing answer plus the route that produced it.
		 * The selector returns a string rather than an object: store selectors
		 * compare with Object.is, so a fresh object every read would re-render
		 * forever. JSON keeps the text from colliding with the field layout.
		 */
		function closingAnswer(useChat) {
			if (typeof useChat !== "function") return EMPTY_ANSWER;
			return useChat((snapshot) => {
				const store = snapshot?.nodes;
				const values = typeof store?.values === "function" ? store.values() : [];
				let busy = snapshot?.legacy?.partial !== null && snapshot?.legacy?.partial !== void 0;
				let bestSeq = -1;
				let bestText = "";
				let bestProvider = "";
				let bestModel = "";
				for (const node of values) {
					const data = node?.data;
					if (data?.status === "running") busy = true;
					const finalNode = data?.closing?.finalNode;
					if (finalNode === void 0 || finalNode === null) continue;
					const seq = typeof data?.seq === "number" ? data.seq : -1;
					if (seq <= bestSeq) continue;
					const blocks = Array.isArray(finalNode.blocks) ? finalNode.blocks : [];
					bestSeq = seq;
					bestText = blocks
						.filter((block) => block?.kind === "text" && typeof block.text === "string")
						.map((block) => block.text)
						.join("\n")
						.trim();
					// The route that actually wrote this answer. The Host forwards it, so a
					// suggestion call cannot drift onto an unrelated default model.
					const meta = finalNode.providerMetadata;
					bestProvider = typeof meta?.provider === "string" ? meta.provider : "";
					bestModel = typeof meta?.model === "string" ? meta.model : "";
				}
				return JSON.stringify({ seq: bestSeq, busy, provider: bestProvider, model: bestModel, text: bestText });
			});
		}

		/** Parse the packed selector value, tolerating a malformed read. */
		function parseAnswer(value) {
			try {
				const parsed = JSON.parse(String(value ?? EMPTY_ANSWER));
				if (parsed !== null && typeof parsed === "object") {
					return {
						seq: typeof parsed.seq === "number" ? parsed.seq : -1,
						busy: parsed.busy === true,
						provider: typeof parsed.provider === "string" ? parsed.provider : "",
						model: typeof parsed.model === "string" ? parsed.model : "",
						text: typeof parsed.text === "string" ? parsed.text : ""
					};
				}
			} catch (_error) {}
			return { seq: -1, busy: false, provider: "", model: "", text: "" };
		}

		/** Text of one user Chat node, whatever wrapper the projection uses. */
		function userTextOf(node) {
			const data = node?.data !== null && node?.data !== void 0 ? node.data : node;
			const content = Array.isArray(data?.content)
				? data.content
				: Array.isArray(node?.content)
					? node.content
					: [];
			return content
				.filter((block) => block?.type === "text" && typeof block.text === "string")
				.map((block) => block.text)
				.join("\n")
				.trim();
		}

		/** The human message that opened the current exchange, for prompt context. */
		function lastHumanText(useChat) {
			if (typeof useChat !== "function") return "";
			return useChat((snapshot) => {
				const store = snapshot?.nodes;
				const values = typeof store?.values === "function" ? store.values() : [];
				const legacy = Array.isArray(snapshot?.legacy?.nodes) ? snapshot.legacy.nodes : [];
				let bestSeq = -1;
				let best = "";
				for (const node of [...values, ...legacy]) {
					const data = node?.data !== null && node?.data !== void 0 ? node.data : node;
					const kind = data?.kind ?? node?.kind;
					if (kind !== "user") continue;
					const seq = typeof data?.seq === "number" ? data.seq : typeof node?.seq === "number" ? node.seq : -1;
					if (seq < bestSeq) continue;
					const text = userTextOf(node);
					if (text === "") continue;
					bestSeq = seq;
					best = text;
				}
				return best;
			});
		}

		// ── composer focus helper ───────────────────────────────────────────

		function focusComposer() {
			if (typeof document === "undefined") return;
			const card = document.querySelector("[data-composer-card]");
			const target = card !== null && card !== void 0 ? card.querySelector('[contenteditable="true"]') : null;
			if (target === null || target === void 0) return;
			target.focus();
			setTimeout(() => {
				try {
					const selection = window.getSelection?.();
					if (selection === null || selection === void 0) return;
					const range = document.createRange();
					range.selectNodeContents(target);
					range.collapse(false);
					selection.removeAllRanges();
					selection.addRange(range);
				} catch (_error) {}
			}, 0);
		}

		// ── dock UI ─────────────────────────────────────────────────────────

		function SuggestDock({ sessionId, t, useChat, useInput, inputActions }) {
			const tr = typeof t === "function" ? t : (key) => key;
			const answer = parseAnswer(closingAnswer(useChat));
			const seq = answer.seq;
			const busy = answer.busy;
			const text = answer.text;
			const draft = useInput((state) => state?.draft ?? "");
			const phase = useInput((state) => state?.phase ?? "plain");
			const human = lastHumanText(useChat);

			const [hideSeq, setHideSeq] = react.useState(dismissedSeq(sessionId));
			const [items, setItems] = react.useState(() => cachedSuggestions(sessionId, seq));

			react.useEffect(() => {
				setHideSeq(dismissedSeq(sessionId));
			}, [sessionId]);

			// Resume the same answer on focus, including one first seen in a hidden tab.
			react.useEffect(() => {
				if (seq < 0) return;
				let alive = true;
				const memo = cachedSuggestions(sessionId, seq);
				setItems(memo);
				if (memo !== null || text.trim() === "" || phase !== "plain" || busy ||
					hideSeq === seq || dismissedSeq(sessionId) === seq || String(draft ?? "").trim() !== "") return;
				const routeForAnswer = answer.provider && answer.model ? { provider: answer.provider, model: answer.model } : null;
				const load = (retry) => {
					if (!alive || (typeof document !== "undefined" && document.visibilityState === "hidden")) return;
					if (retry) failed.delete(keyOf(sessionId, seq));
					requestSuggestions(sessionId, seq, text, human, langOf(), routeForAnswer).then(items => {
						if (alive) setItems(items);
					});
				};
				const resume = () => load(true);
				load(false);
				window.addEventListener("focus", resume);
				document.addEventListener("visibilitychange", resume);
				return () => {
					alive = false;
					window.removeEventListener("focus", resume);
					document.removeEventListener("visibilitychange", resume);
				};
			}, [sessionId, seq, text, human, phase, busy, draft, hideSeq, answer.provider, answer.model]);

			const hidden = hideSeq === seq && seq >= 0;
			const visible = phase === "plain" && busy !== true && hidden !== true;
			const showRow = visible && String(draft ?? "").trim() === "" && Array.isArray(items) && items.length > 0;

			react.useEffect(() => {
				reportDebug({
					event: "dock",
					sessionId,
					seq,
					textChars: text.length,
					phase,
					busy,
					draftEmpty: String(draft ?? "").trim() === "",
					hidden,
					items: Array.isArray(items) ? items.length : -1,
					showRow,
					inFlight: inflight.has(keyOf(sessionId, seq)),
					failed: failed.has(keyOf(sessionId, seq))
				});
			}, [sessionId, seq, text, phase, busy, draft, hidden, items, showRow]);

			if (showRow !== true) return null;

			const fill = (suggestion, send) => {
				if (send === true && typeof inputActions?.submit === "function") {
					inputActions.setDraft(suggestion.prompt);
					inputActions.submit();
				} else {
					inputActions.setDraft(suggestion.prompt);
					focusComposer();
				}
			};

			return react.createElement(
				"section",
				{
					className: "dsh-suggest-dock",
					"data-dsh-suggest-dock": true,
					"aria-label": tr("dock.label"),
					title: tr("dock.hint")
				},
				react.createElement(
					"div",
					{ className: "dsh-suggest-row" },
					items.map((suggestion) =>
						react.createElement(
							"button",
							{
								key: suggestion.id,
								type: "button",
								className: "dsh-suggest-chip",
								title: suggestion.prompt,
								onMouseDown: (event) => event.preventDefault(),
								onClick: (event) => fill(suggestion, event.metaKey === true || event.ctrlKey === true)
							},
							suggestion.label
						)
					),
					react.createElement(
						"button",
						{
							type: "button",
							className: "dsh-suggest-dismiss",
							title: tr("dock.dismiss"),
							"aria-label": tr("dock.dismiss"),
							onMouseDown: (event) => event.preventDefault(),
							onClick: () => {
								dismiss(sessionId, seq);
								setHideSeq(seq);
							}
						},
						react.createElement(
							"svg",
							{
								width: 12,
								height: 12,
								viewBox: "0 0 24 24",
								fill: "none",
								stroke: "currentColor",
								strokeWidth: 2,
								strokeLinecap: "round",
								"aria-hidden": "true"
							},
							react.createElement("path", { d: "M6 6l12 12M18 6L6 18" })
						)
					)
				)
			);
		}

		// ── styles ──────────────────────────────────────────────────────────

		const CSS = [
			".dsh-suggest-dock{box-sizing:border-box;width:100%;max-width:var(--dsh-composer-card-max-width,760px);margin:0 auto;padding:0 var(--dsh-composer-side-clearance,16px) 6px}",
			".dsh-suggest-row{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:0 4px}",
			".dsh-suggest-chip{box-sizing:border-box;max-width:100%;height:26px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-specific-menu,#fff);color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:12px;line-height:25px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
			".dsh-suggest-chip:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l3)}",
			".dsh-suggest-dismiss{display:grid;place-items:center;width:20px;height:20px;padding:0;border:none;border-radius:5px;background:0 0;color:var(--dsw-alias-label-tertiary);cursor:pointer;flex:none}",
			".dsh-suggest-dismiss:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}",
			"@media (max-width:560px){.dsh-suggest-chip{max-width:100%;font-size:11px}}"
		].join("\n");

		function installStyles() {
			if (typeof document === "undefined") return;
			if (document.querySelector('style[data-plugin-css="dsh-suggest-replies/dock.css"]') !== null) return;
			const tag = document.createElement("style");
			tag.dataset.plugin = "dsh-suggest-replies";
			tag.dataset.pluginCss = "dsh-suggest-replies/dock.css";
			tag.textContent = CSS;
			document.head.appendChild(tag);
		}

		// ── plugin body ─────────────────────────────────────────────────────

		const inject = ["slots", "locale"];

		function apply(ctx) {
			installStyles();
			loadDismissals();
			language = detectLanguage();
			reportDebug({ event: "client-loaded", version: "0.4.3", mount: Date.now() });
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), "dsh-suggest: dictionaries");

			ctx.effect(() => {
				return ctx.on("locale/change", (snapshot) => {
					const next = snapshot?.locale ?? snapshot?.id ?? snapshot?.language;
					if (typeof next === "string" && next !== "") setLanguage(next);
				});
			}, "dsh-suggest: locale watcher");

			ctx.slots.inject("conversation.input.dock", () => {
				const dispose = ctx.slots.register(
					{
						name: "conversation.input.dock",
						id: "suggest-replies",
						order: 6,
						locale: NS
					},
					SuggestDock
				);
				return () => dispose();
			});
		}

		exports.apply = apply;
		exports.inject = inject;
		exports.__test = {
			requestSuggestions,
			suggestionsFor: (sessionId, seq) => cachedSuggestions(sessionId, seq),
			seed: (sessionId, seq, items) => remember(keyOf(sessionId, seq), items),
			clear: () => {
				settled.clear();
				failed.clear();
			},
			setLanguage: (value) => setLanguage(value),
			language: () => langOf(),
			endpoint: ENDPOINT
		};
		return module.exports;
	}
});
