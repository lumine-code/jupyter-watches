const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { CompositeDisposable, Disposable, Emitter } = require("lumine");
const { recordRequest, createOutputAccumulator } = require("../helpers/request-fixture");
describe("jupyter-watches surviving service connections", () => {
  let editor, pane, leases, kernel;
  const flush = () =>
    new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  beforeEach(async (t) => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      t.mock.method(lumine.shell, method, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    t.mock.method(lumine.clipboard, "write", () => {});
    leases = [];
    globalThis.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("jupyter-watches");
    editor = await lumine.workspace.open();
    editor.setText("value");
    editor.selectAll();
    kernel = makeKernel("owned");
  });
  afterEach(async () => {
    for (const lease of leases) lease.dispose();
    pane?.destroy();
    editor?.destroy();
    if (lumine.packages.isPackageLoaded("jupyter-watches"))
      await lumine.packages.unloadPackage("jupyter-watches");
    await lumine.fileWatchClient.settlePendingTeardown();
  });
  function makeKernel(name) {
    return {
      id: name,
      generation: 0,
      language: "javascript",
      grammar: lumine.grammars.nullGrammar,
      requests: [],
      request(specification) {
        return recordRequest(this, specification);
      },
      onDidChangeGeneration: () => new Disposable(),
      onDidBecomeIdle: () => new Disposable(),
    };
  }
  function provider(target = kernel) {
    return {
      getActiveKernel: () => target,
      getKernelForEditor: () => target,
      peekKernelState: () => ({ language: target.language }),
      onDidChangeKernel: () => new Disposable(),
      onDidRemoveKernel: () => new Disposable(),
    };
  }
  function context() {
    return {
      getFocusedEditor: (event) =>
        event?.target?.closest?.("lumine-text-editor")?.getModel?.() || editor,
      getExpressionAtCursor: (target) => target.getSelectedText(),
    };
  }
  function output(prefix) {
    const etch = require("@lumine-code/etch");
    return {
      createOutputAccumulator,
      truncateOutput: (text) => ({ text, truncated: false }),
      ansiNodes: (text) => prefix + text,
      normalizeOutput: (value) => value,
      renderDisplay: (value) => etch.dom("pre", {}, prefix + (value.text || "")),
    };
  }
  function provide(name, payload) {
    const lease = lumine.packages.serviceHub.provide(name, "1.0.0", payload);
    leases.push(lease);
    return lease;
  }
  async function run(target = kernel) {
    const previous = target.requests.length;
    await lumine.commands.dispatch(editor.element, "jupyter-watches:add");
    await flush();
    const request = target.requests[previous];
    assert.equal(request?.specification.code, "value");
    if (request) {
      request.receive({ output_type: "stream", name: "stdout", text: "docs" });
      request.finish();
    }
    await flush();
    pane = lumine.workspace
      .paneForURI("lumine://jupyter-watches")
      ?.getItems()
      .find((item) => item.getURI?.() === "lumine://jupyter-watches");
    assert.ok(pane?.element.textContent.includes("docs"));
    return pane;
  }

  it("keeps unchanged rich output mounted while editing or adding a watch", async (t) => {
    provide("jupyter.kernel", provider());
    provide("jupyter.context", context());
    const service = output("latest:");
    const render = t.mock.method(service, "renderDisplay");
    provide("jupyter.output", service);
    await run();
    const store = pane.session.storeFor();
    const [watch] = store.watches;
    const [input] = store.editors.keys();
    const node = pane.element.querySelector(".multiline-container pre");
    render.mock.resetCalls();
    input.element.dispatchEvent(new FocusEvent("blur"));
    assert.equal(kernel.requests.length, 1);
    for (const character of ".shape") {
      input.insertText(character);
      await flush();
    }
    assert.equal(watch.getCode(), input.getText());
    const pause = pane.element.querySelector(".watch-pause-btn");
    input.element.dispatchEvent(new FocusEvent("blur", { relatedTarget: pause }));
    assert.equal(kernel.requests.length, 1);
    store.createWatch();
    await flush();
    assert.equal(pane.element.querySelectorAll(".watch-view").length, 2);
    assert.equal(pane.element.querySelector(".multiline-container pre"), node);
    assert.equal(render.mock.callCount(), 0);
    input.element.dispatchEvent(new FocusEvent("blur", { relatedTarget: editor.element }));
    assert.equal(kernel.requests.at(-1).code, input.getText());
    assert.equal(kernel.requests.length, 2);
  });

  it("refreshes a visible result without clearing it while its query is pending", async () => {
    provide("jupyter.kernel", provider());
    provide("jupyter.context", context());
    provide("jupyter.output", output(""));
    await run();
    const [watch] = pane.session.storeFor().watches;
    const result = () => pane.element.querySelector(".multiline-container");
    const previous = result().firstChild;
    watch.run();
    await flush();
    assert.equal(result().textContent, "docs");
    assert.equal(result().firstChild, previous);
    kernel.requests.at(-1).receive({ output_type: "stream", name: "stdout", text: "new" });
    kernel.requests.at(-1).finish();
    await flush();
    assert.equal(result().textContent, "new");
    assert.equal(watch.outputStore.length, 2);
    watch.run();
    kernel.requests.at(-1).finish();
    await flush();
    assert.equal(result().textContent, "");
    assert.equal(watch.outputStore.length, 3);
  });

  it("updates hidden watch models without rendering output or attaching to other kernels", async (t) => {
    provide("jupyter.kernel", provider());
    provide("jupyter.context", context());
    const service = output("");
    const render = t.mock.method(service, "renderDisplay");
    provide("jupyter.output", service);
    await run();
    const [watch] = pane.session.storeFor().watches;
    const hidden = makeKernel("hidden");
    const subscribe = t.mock.method(hidden, "onDidBecomeIdle");
    lumine.workspace.hide(pane);
    render.mock.resetCalls();
    pane.session.setKernel(hidden);
    await flush();
    watch.run();
    kernel.requests
      .at(-1)
      .receive({ output_type: "stream", name: "stdout", text: "hidden output" });
    kernel.requests.at(-1).finish();
    pane.session.setKernel(kernel);
    await flush();
    assert.equal(subscribe.mock.callCount(), 0);
    assert.equal(render.mock.callCount(), 0);
    assert.equal(watch.outputStore.selectedOutputs[0].text, "hidden output");
    lumine.workspace.showDockItem(pane);
    assert.equal(pane.element.querySelector(".multiline-container").textContent, "hidden output");
    assert.equal(render.mock.callCount(), 1);
  });

  it("contains wheel reversals in an overflowing result and releases an axis once it fits", async () => {
    lumine.config.set("core.smoothScrolling", false);
    provide("jupyter.kernel", provider());
    provide("jupyter.context", context());
    provide("jupyter.output", output(""));
    await run();
    const [watch] = pane.session.storeFor().watches;
    const outer = pane.element.querySelector(".watch-sidebar");
    const inner = pane.element.querySelector(".multiline-container");
    outer.style.height = "120px";
    inner.style.maxHeight = "80px";
    watch.outputStore.appendOutput({
      output_type: "stream",
      name: "stdout",
      text: "\nline".repeat(80),
    });
    await globalThis.waitForFrames(
      () => getComputedStyle(inner).overscrollBehaviorY === "contain",
      {
        description: "wheel containment on the capped watch result",
      },
    );
    const wheel = async (deltaY) => {
      inner.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY }));
      await flush();
    };
    outer.scrollTop = 0;
    inner.scrollTop = inner.scrollHeight;
    const end = inner.scrollTop;
    assert.ok(end > 0);
    await wheel(40);
    assert.equal(outer.scrollTop, 0);
    await wheel(-40);
    assert.ok(inner.scrollTop < end);
    assert.equal(outer.scrollTop, 0);
    inner.style.maxHeight = "none";
    await globalThis.waitForFrames(
      () =>
        inner.clientHeight === inner.scrollHeight &&
        getComputedStyle(inner).overscrollBehaviorY === "auto",
      { description: "handoff after the entire result fits" },
    );
    await wheel(40);
    assert.ok(outer.scrollTop > 0);
  });
  it("retains the shared kernel provider after its newest connection retires", async () => {
    const service = provider();
    provide("jupyter.kernel", service);
    const latest = provide("jupyter.kernel", service);
    provide("jupyter.context", context());
    await run();
    const session = lumine.packages.getActivePackage("jupyter-watches").mainModule.getSession();
    const store = session.storeFor(kernel);
    const [watch] = store.watches;
    watch.run();
    const pending = kernel.requests.at(-1);
    latest.dispose();
    await flush();
    assert.equal(session.storeFor(kernel), store);
    assert.deepEqual(store.watches, [watch]);
    assert.notEqual(pending.disposed, true);

    pending.receive({ output_type: "stream", name: "stdout", text: "retained result" });
    pending.finish();
    await flush();
    assert.ok(pane.element.textContent.includes("retained result"));
  });
  it("restores the surviving kernel provider after its replacement retires", async () => {
    provide("jupyter.kernel", provider());
    const other = makeKernel("other");
    const latest = provide("jupyter.kernel", provider(other));
    provide("jupyter.context", context());
    await run(other);
    latest.dispose();
    await flush();
    await run();
  });
  it("uses the surviving kernel for watches added during the newer provider's cleanup", async (t) => {
    const main = lumine.packages.getActivePackage("jupyter-watches").mainModule;
    const cache = main.provideMcpTools().find(({ name }) => name === "ListJupyterWatches");
    const runningKernels = t.mock.fn(globalThis.mockResult.value([kernel]));
    provide("jupyter.kernel", { ...provider(), getRunningKernels: runningKernels });
    const other = makeKernel("retiring");
    const lookup = t.mock.fn(() => other);
    const state = t.mock.fn(
      globalThis.mockResult.value({
        language: other.language,
      }),
    );
    const hub = lumine.packages.serviceHub;
    const publications = { registrations: new CompositeDisposable() };
    let command, cached;
    leases.push(
      hub.consume(
        "spec.before-watches-kernel",
        "1.0.0",
        () =>
          new Disposable(() => {
            cached = cache.execute({ kernelId: kernel.id });
            command = lumine.commands.dispatch(editor.element, "jupyter-watches:add");
          }),
      ),
      publications.registrations,
    );
    hub.provideForActivation("spec.before-watches-kernel", { "1.0.0": {} }, publications);
    hub.provideForActivation(
      "jupyter.kernel",
      { "1.0.0": { ...provider(other), getKernelForEditor: lookup, peekKernelState: state } },
      publications,
    );

    publications.registrations.dispose();
    await command;

    assert.equal(cached.status, "cache-unavailable");
    assert.equal(runningKernels.mock.callCount(), 0);
    assert.equal(lookup.mock.callCount(), 0);
    assert.equal(state.mock.callCount(), 0);
    assert.equal(other.requests.length, 0);
    assert.deepEqual(
      kernel.requests.map(({ specification }) => specification.code),
      ["value"],
    );
  });
  it("ignores an obsolete kernel callback when the same provider is rebound inside its emission", () => {
    const events = new Emitter();
    const rebound = makeKernel("rebound");
    let active = kernel;
    const service = {
      ...provider(),
      getActiveKernel: () => active,
      onDidChangeKernel: (callback) => events.on("active kernel", callback),
    };
    leases.push(
      events,
      events.on("active kernel", () => {
        const replacement = provide("jupyter.kernel", provider(makeKernel("replacement")));
        active = rebound;
        replacement.dispose();
      }),
    );
    provide("jupyter.kernel", service);
    const session = lumine.packages.getActivePackage("jupyter-watches").mainModule.getSession();
    assert.equal(session.kernel.id, kernel.id);

    events.emit("active kernel", makeKernel("obsolete"));

    assert.equal(session.provider === service, true);
    assert.equal(session.kernel.id, "rebound");
  });
  it("retains the shared renderer for the actual displayed result", async (t) => {
    provide("jupyter.kernel", provider());
    provide("jupyter.context", context());
    const service = output("shared:");
    const first = provide("jupyter.output", service);
    const latest = provide("jupyter.output", service);
    await run();
    const changed = t.mock.fn();
    leases.push(pane.session.onDidChangeOutput(changed));
    latest.dispose();
    await flush();
    assert.ok(pane.element.textContent.includes("shared:docs"));
    assert.equal(changed.mock.callCount(), 0);
    first.dispose();
    await flush();
    assert.equal(pane.element.querySelector(".multiline-container").textContent, "docs");
    assert.equal(changed.mock.callCount(), 1);
  });
  it("restores the surviving renderer for the actual displayed result", async () => {
    provide("jupyter.kernel", provider());
    provide("jupyter.context", context());
    provide("jupyter.output", output("first:"));
    const latest = provide("jupyter.output", output("second:"));
    await run();
    assert.ok(pane.element.textContent.includes("second:docs"));
    latest.dispose();
    await flush();
    assert.ok(pane.element.textContent.includes("first:docs"));
  });
  for (const hasSurvivor of [true, false]) {
    const fallback = hasSurvivor ? "a surviving renderer" : "plain text";
    const expected = hasSurvivor ? "live:docs" : "docs";
    it(`renders ${fallback} in a mounted watch during earlier activation cleanup`, async (t) => {
      provide("jupyter.kernel", provider());
      provide("jupyter.context", context());
      if (hasSurvivor) provide("jupyter.output", output("live:"));
      const retiring = output("retiring:");
      const renderRetired = t.mock.method(retiring, "renderDisplay");
      const etch = require("@lumine-code/etch");
      const renderWatch = t.mock.method(require("../../lib/watch").prototype, "render");
      const hub = lumine.packages.serviceHub;
      const publications = { registrations: new CompositeDisposable() };
      let watch, textDuringCleanup;
      leases.push(
        hub.consume(
          "spec.before-watches-output",
          "1.0.0",
          () =>
            new Disposable(() => {
              if (!watch) return;
              etch.updateSync(watch);
              textDuringCleanup = watch.element.querySelector(".multiline-container").textContent;
            }),
        ),
        publications.registrations,
      );
      hub.provideForActivation("spec.before-watches-output", { "1.0.0": {} }, publications);
      hub.provideForActivation("jupyter.output", { "1.0.0": retiring }, publications);
      await run();
      assert.ok(pane.element.textContent.includes("retiring:docs"));
      watch = renderWatch.mock.calls.at(-1).this;
      const input = watch.editor;
      const record = watch.store.outputStore.history[0];
      renderRetired.mock.resetCalls();

      publications.registrations.dispose();

      assert.equal(textDuringCleanup, expected);
      assert.equal(renderRetired.mock.callCount(), 0);
      await flush();
      assert.equal(pane.element.querySelector(".multiline-container").textContent, expected);
      assert.equal(watch.editor, input);
      assert.equal(watch.store.outputStore.history[0], record);
    });
  }
  it("retains the real command editor's context after its newest shared connection retires", async () => {
    provide("jupyter.kernel", provider());
    const service = context();
    provide("jupyter.context", service);
    const latest = provide("jupyter.context", service);
    latest.dispose();
    await run();
  });
  it("uses the live editor context for a watch added during provider cleanup", async (t) => {
    provide("jupyter.kernel", provider());
    const alternate = lumine.workspace.buildTextEditor();
    alternate.setText("retired");
    alternate.selectAll();
    const previous = t.mock.fn(globalThis.mockResult.value(editor));
    const retiring = t.mock.fn(() => alternate);
    provide("jupyter.context", { getFocusedEditor: previous });
    const hub = lumine.packages.serviceHub;
    const publications = { registrations: new CompositeDisposable() };
    let command;
    leases.push(
      hub.consume(
        "spec.before-watches-context",
        "1.0.0",
        () =>
          new Disposable(() => {
            command = lumine.commands.dispatch(editor.element, "jupyter-watches:add");
          }),
      ),
      publications.registrations,
    );
    hub.provideForActivation("spec.before-watches-context", { "1.0.0": {} }, publications);
    hub.provideForActivation(
      "jupyter.context",
      { "1.0.0": { getFocusedEditor: retiring } },
      publications,
    );
    try {
      publications.registrations.dispose();
      await command;

      assert.equal(previous.mock.callCount(), 1);
      assert.equal(retiring.mock.callCount(), 0);
      assert.deepEqual(
        kernel.requests.map(({ specification }) => specification.code),
        ["value"],
      );
    } finally {
      alternate.destroy();
    }
  });
  it("keeps ordinary latest live providers and their actual command results", async () => {
    const first = provide("jupyter.kernel", provider(makeKernel("previous")));
    provide("jupyter.kernel", provider());
    provide("jupyter.context", context());
    provide("jupyter.output", output("live:"));
    first.dispose();
    await run();
    assert.ok(pane.element.textContent.includes("live:docs"));
  });
});
