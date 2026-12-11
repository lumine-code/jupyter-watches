const { CompositeDisposable, Disposable, Emitter } = require("lumine");
const { recordRequest, createOutputAccumulator } = require("./request-fixture");
describe("jupyter-watches surviving service connections", () => {
  let editor, pane, leases, kernel;
  const flush = () =>
    new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  beforeEach(async () => {
    jasmine.useRealClock();
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      spyOn(lumine.shell, method).and.resolveTo();
    spyOn(lumine.application, "openWindow").and.resolveTo();
    spyOn(lumine.clipboard, "write");
    leases = [];
    jasmine.attachToDOM(lumine.workspace.getElement());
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
    expect(request?.specification.code).toBe("value");
    if (request) {
      request.receive({ output_type: "stream", name: "stdout", text: "docs" });
      request.finish();
    }
    await flush();
    pane = lumine.workspace
      .paneForURI("lumine://jupyter-watches")
      ?.getItems()
      .find((item) => item.getURI?.() === "lumine://jupyter-watches");
    expect(pane?.element.textContent).toContain("docs");
    return pane;
  }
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
    expect(session.storeFor(kernel)).toBe(store);
    expect(store.watches).toEqual([watch]);
    expect(pending.disposed).not.toBeTrue();

    pending.receive({ output_type: "stream", name: "stdout", text: "retained result" });
    pending.finish();
    await flush();
    expect(pane.element.textContent).toContain("retained result");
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
  it("uses the surviving kernel for watches added during the newer provider's cleanup", async () => {
    const main = lumine.packages.getActivePackage("jupyter-watches").mainModule;
    const cache = main.provideMcpTools().find(({ name }) => name === "ListJupyterWatches");
    const runningKernels = jasmine.createSpy("live kernel enumeration").and.returnValue([kernel]);
    provide("jupyter.kernel", { ...provider(), getRunningKernels: runningKernels });
    const other = makeKernel("retiring");
    const lookup = jasmine.createSpy("retiring kernel lookup").and.returnValue(other);
    const state = jasmine.createSpy("retiring kernel state").and.returnValue({
      language: other.language,
    });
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

    expect(cached.status).toBe("cache-unavailable");
    expect(runningKernels).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect(state).not.toHaveBeenCalled();
    expect(other.requests.length).toBe(0);
    expect(kernel.requests.map(({ specification }) => specification.code)).toEqual(["value"]);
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
    expect(session.kernel.id).toBe(kernel.id);

    events.emit("active kernel", makeKernel("obsolete"));

    expect(session.provider === service).toBeTrue();
    expect(session.kernel.id).toBe("rebound");
  });
  it("retains the shared renderer for the actual displayed result", async () => {
    provide("jupyter.kernel", provider());
    provide("jupyter.context", context());
    const service = output("shared:");
    const first = provide("jupyter.output", service);
    const latest = provide("jupyter.output", service);
    await run();
    const changed = jasmine.createSpy("changed output renderer");
    leases.push(pane.session.onDidChangeOutput(changed));
    latest.dispose();
    await flush();
    expect(pane.element.textContent).toContain("shared:docs");
    expect(changed).not.toHaveBeenCalled();
    first.dispose();
    await flush();
    expect(pane.element.querySelector(".multiline-container").textContent).toBe("docs");
    expect(changed).toHaveBeenCalledTimes(1);
  });
  it("restores the surviving renderer for the actual displayed result", async () => {
    provide("jupyter.kernel", provider());
    provide("jupyter.context", context());
    provide("jupyter.output", output("first:"));
    const latest = provide("jupyter.output", output("second:"));
    await run();
    expect(pane.element.textContent).toContain("second:docs");
    latest.dispose();
    await flush();
    expect(pane.element.textContent).toContain("first:docs");
  });
  for (const hasSurvivor of [true, false]) {
    const fallback = hasSurvivor ? "a surviving renderer" : "plain text";
    const expected = hasSurvivor ? "live:docs" : "docs";
    it(`renders ${fallback} in a mounted watch during earlier activation cleanup`, async () => {
      provide("jupyter.kernel", provider());
      provide("jupyter.context", context());
      if (hasSurvivor) provide("jupyter.output", output("live:"));
      const retiring = output("retiring:");
      const renderRetired = spyOn(retiring, "renderDisplay").and.callThrough();
      const etch = require("@lumine-code/etch");
      const renderWatch = spyOn(require("../lib/watch").prototype, "render").and.callThrough();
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
      expect(pane.element.textContent).toContain("retiring:docs");
      watch = renderWatch.calls.mostRecent().object;
      const input = watch.editor;
      const record = watch.store.outputStore.history[0];
      renderRetired.calls.reset();

      publications.registrations.dispose();

      expect(textDuringCleanup).toBe(expected);
      expect(renderRetired).not.toHaveBeenCalled();
      await flush();
      expect(pane.element.querySelector(".multiline-container").textContent).toBe(expected);
      expect(watch.editor).toBe(input);
      expect(watch.store.outputStore.history[0]).toBe(record);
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
  it("uses the live editor context for a watch added during provider cleanup", async () => {
    provide("jupyter.kernel", provider());
    const alternate = lumine.workspace.buildTextEditor();
    alternate.setText("retired");
    alternate.selectAll();
    const previous = jasmine.createSpy("live context").and.returnValue(editor);
    const retiring = jasmine.createSpy("retiring context").and.returnValue(alternate);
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

      expect(previous).toHaveBeenCalledTimes(1);
      expect(retiring).not.toHaveBeenCalled();
      expect(kernel.requests.map(({ specification }) => specification.code)).toEqual(["value"]);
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
    expect(pane.element.textContent).toContain("live:docs");
  });
});
