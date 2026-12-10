// Smoke test for dsh-suggest-replies' client bundle (no browser needed).
// The row is model-only: these tests cover the dock render, chip clicks, hide
// conditions, per-answer dismissal, and the Host request lifecycle.
const fs = require("fs");
const vm = require("vm");
const path = require("path");
const assert = require("assert");

const code = fs.readFileSync(path.join(__dirname, "..", "lib", "client.js"), "utf8");

function makeElement(tag) {
  return {
    tagName: String(tag).toUpperCase(),
    dataset: {},
    style: {},
    children: [],
    textContent: "",
    setAttribute() {},
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    querySelector() {
      return null;
    },
    focus() {},
    getBoundingClientRect() {
      return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    }
  };
}

const listeners = new Map();
const documentStub = {
  documentElement: { lang: "zh-CN" },
  visibilityState: "visible",
  head: makeElement("head"),
  body: makeElement("body"),
  querySelector() {
    return null;
  },
  addEventListener(name, handler) { listeners.set(name, handler); },
  removeEventListener(name) { listeners.delete(name); },
  createElement(tag) {
    return makeElement(tag);
  },
  createRange() {
    return { selectNodeContents() {}, collapse() {} };
  }
};

// A hook harness that keeps state between renders, so the request effect and the
// result-driven re-render can be exercised like React would.
let slots = [];
let cursor = 0;
let version = 0;
const effects = [];

const reactStub = {
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children: children.flat() };
  },
  useState(initial) {
    const index = cursor;
    cursor += 1;
    if (slots[index] === undefined) slots[index] = typeof initial === "function" ? initial() : initial;
    const set = (next) => {
      const value = typeof next === "function" ? next(slots[index]) : next;
      if (!Object.is(value, slots[index])) {
        slots[index] = value;
        version += 1;
      }
    };
    return [slots[index], set];
  },
  useRef(value) {
    const index = cursor;
    cursor += 1;
    if (slots[index] === undefined) slots[index] = { current: value };
    return slots[index];
  },
  useEffect(factory, deps) {
    effects.push({ factory, deps });
  },
  useMemo(factory) {
    return factory();
  },
  useSyncExternalStore() {
    return [];
  }
};

const calls = [];
let respond = async () => ({
  ok: true,
  json: async () => ({ ok: true, suggestions: [{ label: "模型建议", prompt: "按模型建议继续。" }] })
});

let loaded = null;
const sandbox = {
  window: {
    __ModuleLoader__: {
      load(definition) {
        loaded = definition.factory((name) => {
          if (name === "react") return reactStub;
          throw new Error("unexpected require: " + name);
        });
      }
    },
    getSelection() {
      return { removeAllRanges() {} };
    },
    addEventListener() {},
    removeEventListener() {}
  },
  document: documentStub,
  navigator: { language: "zh-CN" },
  setTimeout,
  clearTimeout,
  console,
  Date,
  Math,
  Object,
  JSON,
  String,
  Number,
  Array,
  Map,
  Set,
  Symbol,
  RegExp,
  AbortController,
  fetch: async (url, init) => {
    if (url !== "/plugin/suggest-replies/suggest") return { ok: true, json: async () => ({}) };
    calls.push({ url, init });
    return respond(url, init);
  }
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(code, sandbox, { filename: "lib/client.js" });

assert.ok(loaded, "bundle should expose a module");
assert.strictEqual(typeof loaded.apply, "function");
const api = loaded.__test;
assert.ok(api, "test hooks should be exported");
assert.strictEqual(api.endpoint, "/plugin/suggest-replies/suggest");

// ---- plugin registration --------------------------------------------------
const registrations = [];
const ctx = {
  effect(fn) {
    fn();
  },
  on() {
    return () => {};
  },
  locale: {
    register() {
      return () => {};
    },
    bind() {
      return (key) => key;
    }
  },
  slots: {
    inject(_key, callback) {
      callback();
    },
    register(definition, component) {
      registrations.push({ definition, component });
      return () => {};
    }
  }
};
loaded.apply(ctx);
assert.strictEqual(registrations.length, 1, "one dock registration");
assert.strictEqual(registrations[0].definition.name, "conversation.input.dock");
assert.strictEqual(registrations[0].definition.id, "suggest-replies");

const Dock = registrations[0].component;
const SESSION = "session-suggest-1";

function snapshotWith(seq, text, status) {
  return {
    nodes: {
      values: () => [
        { kind: "user", data: { kind: "user", seq: 1, content: [{ type: "text", text: "上一句用户消息" }] } },
        {
          kind: "turn-tail",
          data: {
            seq,
            turn: 1,
            time: 0,
            closing: {
              finalNode: {
                blocks: [{ kind: "text", text }],
                providerMetadata: { provider: "route-p", model: "route-m" }
              }
            }
          }
        },
        ...(status === "running" ? [{ kind: "assistant-step", data: { status: "running" } }] : [])
      ]
    },
    legacy: { partial: null }
  };
}

let filled = null;
let submitted = 0;
const inputActions = {
  setDraft(value) {
    filled = value;
  },
  submit() {
    submitted += 1;
  }
};

/** Render once, re-running only effects whose dependencies changed (React-like). */
const effectSlots = [];
function sameDeps(a, b) {
  if (a === undefined || b === undefined) return false;
  if (a.length !== b.length) return false;
  return a.every((value, index) => Object.is(value, b[index]));
}

function renderOnce(options) {
  cursor = 0;
  effects.length = 0;
  const state = options.state ?? { draft: "", phase: "plain" };
  const tree = Dock({
    sessionId: options.sessionId ?? SESSION,
    t: (key) => key,
    useChat: (selector) => selector(options.snapshot ?? snapshotWith(42, "这条回答已经结束。", "settled")),
    useInput: (selector) => selector(state),
    inputActions
  });
  effects.forEach((effect, index) => {
    const previous = effectSlots[index];
    if (previous !== undefined && sameDeps(previous.deps, effect.deps)) return;
    if (previous !== undefined && typeof previous.cleanup === "function") previous.cleanup();
    const cleanup = effect.factory();
    effectSlots[index] = { deps: effect.deps, cleanup };
  });
  return tree;
}

/** Render, flush effects, and re-render while state setters fire (React-like). */
function render(options) {
  let tree = null;
  for (let round = 0; round < 5; round += 1) {
    const before = version;
    tree = renderOnce(options);
    if (version === before) break;
  }
  return tree;
}

/** Let promise chains and the retry timer settle, then re-render. */
async function settle(options) {
  for (let round = 0; round < 5; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return render(options);
}

function chipsOf(tree) {
  const row = tree.children.find((child) => child.props?.className === "dsh-suggest-row");
  assert.ok(row, "chip row should render");
  return row.children.filter((child) => child.props?.className === "dsh-suggest-chip");
}

async function main() {
  // ---- no result yet: the row is not rendered, but the request fires ------
  api.clear();
  calls.length = 0;
  documentStub.visibilityState = "hidden";
  const first = render({});
  assert.equal(calls.length, 0);
  documentStub.visibilityState = "visible";
  listeners.get("visibilitychange")();
  assert.strictEqual(first, null, "no chips before the Host answers");

  const afterFetch = await settle({});
  assert.strictEqual(calls.length, 1, "one request for the answer");
  assert.strictEqual(calls[0].url, "/plugin/suggest-replies/suggest");
  assert.strictEqual(calls[0].init.method, "POST");
  assert.strictEqual(calls[0].init.credentials, "same-origin");
  const body = JSON.parse(calls[0].init.body);
  assert.strictEqual(body.sessionId, SESSION);
  assert.strictEqual(body.seq, 42);
  assert.strictEqual(body.question, "上一句用户消息");
  assert.strictEqual(body.lang, "zh");
  assert.strictEqual(body.provider, "route-p");
  assert.strictEqual(body.model, "route-m");

  assert.notStrictEqual(afterFetch, null, "the row appears once the result lands");
  const chips = chipsOf(afterFetch);
  assert.strictEqual(chips.length, 1);
  assert.strictEqual(chips[0].children[0], "模型建议");
  assert.strictEqual(chips[0].props.title, "按模型建议继续。");

  chips[0].props.onClick({ metaKey: false, ctrlKey: false, preventDefault() {} });
  assert.strictEqual(filled, "按模型建议继续。");
  assert.strictEqual(submitted, 0, "a plain click only fills the draft");

  filled = null;
  chipsOf(render({}))[0].props.onClick({ metaKey: true, ctrlKey: false, preventDefault() {} });
  assert.strictEqual(filled, "按模型建议继续。");
  assert.strictEqual(submitted, 1, "Cmd-click sends through inputActions.submit");

  // A memoised answer does not hit the Host again.
  const before = calls.length;
  await settle({});
  assert.strictEqual(calls.length, before, "cached answers do not call again");

  // ---- hide conditions ----------------------------------------------------
  assert.strictEqual(render({ state: { draft: "typing", phase: "plain" } }), null);
  assert.strictEqual(render({ state: { draft: "", phase: "sending" } }), null);
  assert.strictEqual(
    render({ snapshot: snapshotWith(42, "这条回答已经结束。", "running") }),
    null,
    "a streaming turn hides the row"
  );

  // ---- per-answer dismissal ----------------------------------------------
  const row = render({}).children.find((child) => child.props?.className === "dsh-suggest-row");
  const dismissButton = row.children.find((child) => child.props?.className === "dsh-suggest-dismiss");
  dismissButton.props.onClick();
  assert.strictEqual(render({}), null, "dismissed answer hides the row");

  api.seed(SESSION, 43, [{ id: "s1", label: "新建议", prompt: "新的建议内容。" }]);
  const next = render({ snapshot: snapshotWith(43, "下一条回答。", "settled") });
  assert.notStrictEqual(next, null, "a newer answer shows suggestions again");
  assert.strictEqual(chipsOf(next)[0].children[0], "新建议");

  // ---- empty and failing responses ---------------------------------------
  api.clear();
  respond = async () => ({ ok: true, json: async () => ({ ok: true, suggestions: [] }) });
  assert.strictEqual(await api.requestSuggestions("session-empty", 1, "回答", "问", "zh"), null);
  assert.strictEqual(api.suggestionsFor("session-empty", 1), null, "an empty answer caches nothing");

  api.clear();
  let attempts = 0;
  respond = async () => {
    attempts += 1;
    throw new Error("network down");
  };
  assert.strictEqual(await api.requestSuggestions("session-down", 2, "回答", "问", "zh"), null);
  assert.strictEqual(attempts, 2, "a failure retries exactly once");

  // A transient failure that heals on the retry still yields chips.
  api.clear();
  attempts = 0;
  respond = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("transient");
    return { ok: true, json: async () => ({ ok: true, suggestions: [{ label: "恢复", prompt: "恢复了。" }] }) };
  };
  const recovered = await api.requestSuggestions("session-retry", 3, "回答", "问", "zh");
  assert.strictEqual(attempts, 2);
  assert.strictEqual(recovered[0].prompt, "恢复了。");

  // ---- English/lang switch does not affect the row ------------------------
  api.setLanguage("en");
  assert.strictEqual(api.language(), "en");
  api.setLanguage("zh");
  assert.strictEqual(api.language(), "zh");

  console.log("dsh-suggest-replies: client smoke tests passed");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
