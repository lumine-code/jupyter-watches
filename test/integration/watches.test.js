const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { recordRequest, settle, createOutputAccumulator } = require("../helpers/request-fixture");
const etch = require("@lumine-code/etch");
const { WatchStore } = require("../../lib/watch-store");
const WatchesStore = require("../../lib/watches-store");
const WatchesSession = require("../../lib/watches-session");
const Watches = require("../../lib/watches");
const WatchesPane = require("../../lib/watches-pane");

// This panel used to live inside jupyter-repl and hang its stores off the
// internal Kernel objects. It only ever sees the service surfaces now, so the
// fakes below offer exactly what the contracts document and nothing else.

const flush = (component) => etch.updateSync(component);
function fakeKernel() {
  return {
    displayName: "Python 3",
    language: "python",
    grammar: {
      name: "Python",
      scopeName: "source.python",
    },
    executed: [],
    idleCallbacks: [],
    request(specification) {
      return recordRequest(this, specification);
    },
    onDidBecomeIdle(callback) {
      this.idleCallbacks.push(callback);
      return {
        dispose: () => this.idleCallbacks.splice(this.idleCallbacks.indexOf(callback), 1),
      };
    },
    generation: 0,
    onDidChangeGeneration: () => ({
      dispose() {},
    }),
  };
}
function fakeProvider(kernel = null) {
  const listeners = {
    kernel: [],
    removed: [],
  };
  return {
    listeners,
    getActiveKernel: () => kernel,
    onDidChangeKernel(callback) {
      listeners.kernel.push(callback);
      return {
        dispose: () => {},
      };
    },
    onDidRemoveKernel(callback) {
      listeners.removed.push(callback);
      return {
        dispose: () => {},
      };
    },
  };
}
function fakeOutputService() {
  return {
    createOutputAccumulator,
    normalizeOutput: (output) => output,
    renderDisplay: (output) =>
      etch.dom("pre", {}, output.text || output.data?.["text/plain"] || ""),
  };
}
describe("watch store", () => {
  let kernel;
  let watch;
  beforeEach(() => {
    kernel = fakeKernel();
    watch = new WatchStore(kernel, createOutputAccumulator);
  });
  afterEach(() => {
    watch?.destroy();
    watch = null;
  });
  it("does nothing until it is watching", async () => {
    watch.setCode("df.shape");
    await settle();
    watch.run();
    await settle();
    assert.deepEqual(kernel.executed, []);
  });
  it("runs through the kernel's watch lane once started", async () => {
    watch.setCode("df.shape");
    await settle();
    watch.toggleWatching();
    await settle();
    assert.deepEqual(kernel.executed, ["df.shape"]);
  });
  it("records each result under the run that produced it", async () => {
    watch.setCode("df.shape");
    await settle();
    watch.toggleWatching();
    await settle();
    kernel.lastOnResults({
      output_type: "stream",
      name: "stdout",
      text: "(3, 2)",
    });
    await settle();
    kernel.lastOnResults({
      output_type: "status",
      execution_state: "idle",
    });
    await settle();
    assert.equal(watch.outputStore.runs, 1);
    assert.equal(watch.outputStore.outputs.length, 1);
    watch.run();
    await settle();
    kernel.lastOnResults({
      output_type: "stream",
      name: "stdout",
      text: "(4, 2)",
    });
    await settle();
    kernel.lastOnResults({
      output_type: "status",
      execution_state: "idle",
    });
    await settle();
    assert.equal(watch.outputStore.runs, 2);
    assert.equal(watch.outputStore.outputs.length, 2);
  });
  it("drops a re-run while the previous one is still outstanding", async () => {
    // The idle signal is kernel-wide, so a chatty client can ask for re-runs
    // faster than the expression evaluates. Only one may be in flight; the
    // next idle after completion runs again.
    watch.setCode("df.shape");
    await settle();
    watch.toggleWatching();
    await settle();
    watch.run();
    await settle();
    assert.deepEqual(kernel.executed, ["df.shape"]);
    kernel.lastOnResults({
      output_type: "status",
      execution_state: "idle",
    });
    await settle();
    watch.run();
    await settle();
    assert.deepEqual(kernel.executed, ["df.shape", "df.shape"]);
  });
  it("releases a run the kernel answers with an error", async () => {
    // A restart or a dead process settles an outstanding watch with an error
    // output; the next idle must run again rather than stay latched.
    watch.setCode("df.shape");
    await settle();
    watch.toggleWatching();
    await settle();
    assert.deepEqual(kernel.executed, ["df.shape"]);
    kernel.lastOnResults({
      output_type: "error",
      ename: "ExecutionAborted",
      evalue: "Kernel restarted",
      traceback: [],
    });
    await settle();
    watch.run();
    await settle();
    assert.deepEqual(kernel.executed, ["df.shape", "df.shape"]);
  });
  it("keeps its expression model independent of a view editor", async () => {
    watch.setCode("value");
    assert.equal(watch.editor, undefined);
    assert.equal(watch.getCode(), "value");
    assert.ok(!lumine.workspace.getTextEditors().includes(watch));
  });
  it("drops output that arrives after its watch is destroyed", async () => {
    watch.setCode("value");
    await settle();
    watch.toggleWatching();
    await settle();
    const deliver = kernel.lastOnResults;
    watch.destroy();
    await settle();
    deliver({
      output_type: "stream",
      name: "stdout",
      text: "late value",
    });
    await settle();
    assert.deepEqual(watch.outputStore.outputs, []);
  });
  it("drops an earlier request's late output after a new run starts", async () => {
    watch.setCode("value");
    await settle();
    watch.toggleWatching();
    await settle();
    const earlier = kernel.lastOnResults;
    earlier({
      output_type: "error",
      ename: "KernelGone",
      evalue: "Restarting",
    });
    await settle();
    watch.run();
    await settle();
    const count = watch.outputStore.outputs.length;
    earlier({
      output_type: "stream",
      name: "stdout",
      text: "late value",
    });
    await settle();
    assert.equal(watch.outputStore.outputs.length, count);
    assert.equal(watch._running, true);
  });
  it("settles a run whose kernel wrapper throws synchronously", async () => {
    kernel.request = () => {
      throw new Error("Kernel restarted");
    };
    watch.setCode("value");
    await settle();
    assert.doesNotThrow(() => watch.toggleWatching());
    assert.equal(watch._running, false);
    assert.equal(watch.outputStore.outputs[0].evalue, "Kernel restarted");
  });
});
describe("watches store", () => {
  let kernel;
  let store;
  beforeEach(() => {
    kernel = fakeKernel();
    store = new WatchesStore(kernel, createOutputAccumulator);
  });
  afterEach(() => {
    store?.destroy();
    store = null;
  });
  it("re-runs every watching watch when the kernel falls idle", async () => {
    const watching = store.createWatch();
    watching.setCode("a");
    await settle();
    watching.toggleWatching();
    // Complete the run toggleWatching started, as a real kernel would.
    await settle();
    kernel.lastOnResults({
      output_type: "status",
      execution_state: "idle",
    });
    await settle();
    const paused = store.createWatch();
    paused.setCode("b");
    await settle();
    kernel.executed.length = 0;
    assert.equal(kernel.idleCallbacks.length, 1);
    kernel.idleCallbacks[0]();
    await settle();
    assert.deepEqual(kernel.executed, ["a"]);
  });
  it("reuses the last watch while it is still empty", async () => {
    const first = store.createWatch();
    assert.equal(store.createWatch(), first);
    first.setCode("df");
    await settle();
    assert.notEqual(store.createWatch(), first);
  });
  it("starts watching a selection handed over from an editor", async () => {
    store.addWatchFromEditor({
      getSelectedText: () => "df.head()",
    });
    await settle();
    assert.equal(store.watches.length, 1);
    assert.equal(store.watches[0].getCode(), "df.head()");
    assert.equal(store.watches[0].isWatching, true);
    assert.deepEqual(kernel.executed, ["df.head()"]);
  });
  it("finds and removes a watch by its editor", async () => {
    const watch = store.createWatch();
    const editor = {};
    const edge = store.registerEditor(watch, editor);
    assert.equal(store.removeWatchForEditor(editor), true);
    assert.ok(store.watches.length === 0);
    assert.equal(watch.destroyed, true);
    edge.dispose();
    assert.ok(store.editors.size === 0);
  });
  it("lets go of the idle hook when destroyed", async () => {
    assert.equal(kernel.idleCallbacks.length, 1);
    store.destroy();
    await settle();
    store = null;
    assert.ok(kernel.idleCallbacks.length === 0);
  });
});
describe("watches session", () => {
  let session, outputConnection;
  beforeEach(() => {
    session = new WatchesSession();
    outputConnection = session.consumeOutputService(fakeOutputService());
  });
  afterEach(() => {
    session.destroy();
  });
  it("keeps one store per kernel", async () => {
    const first = fakeKernel();
    const second = fakeKernel();
    session.setProvider(fakeProvider(first));
    await settle();
    const store = session.storeFor();
    assert.equal(session.storeFor(), store);
    assert.notEqual(session.storeFor(second), store);
  });
  it("keeps watch models available without a renderer", async () => {
    outputConnection.dispose();
    session.setProvider(fakeProvider(fakeKernel()));
    assert.notEqual(session.storeFor(), null);
  });
  it("drops the store of a kernel that goes away", async () => {
    const kernel = fakeKernel();
    const provider = fakeProvider(kernel);
    session.setProvider(provider);
    await settle();
    session.storeFor();
    await settle();
    assert.equal(kernel.idleCallbacks.length, 1);
    provider.listeners.removed[0](kernel);
    await settle();
    assert.equal(session.kernel, null);
    assert.ok(kernel.idleCallbacks.length === 0);
  });
  it("releases old models and idle hooks when its kernel provider detaches", async () => {
    const kernel = fakeKernel();
    session.setProvider(fakeProvider(kernel));
    const store = session.storeFor();
    const watch = store.createWatch();
    session.setProvider(null);
    assert.ok(session.stores.size === 0);
    assert.equal(watch.destroyed, true);
    assert.ok(kernel.idleCallbacks.length === 0);
  });
  it("preserves expressions and owned history across renderer removal and replacement", async () => {
    const kernel = fakeKernel();
    session.setProvider(fakeProvider(kernel));
    const original = session.storeFor();
    const watch = original.createWatch();
    watch.setCode("value");
    watch.outputStore.appendOutput({
      output_type: "stream",
      name: "stdout",
      text: "retained",
    });
    outputConnection.dispose();
    session.consumeOutputService(fakeOutputService());
    assert.equal(session.storeFor(), original);
    assert.equal(watch.getCode(), "value");
    assert.equal(watch.outputStore.outputs[0].text, "retained");
    assert.notEqual(watch.destroyed, true);
    assert.equal(kernel.idleCallbacks.length, 1);
  });
});
describe("watches panel", () => {
  let component;
  let session;
  beforeEach(() => {
    session = new WatchesSession();
    session.consumeOutputService(fakeOutputService());
  });
  afterEach(() => {
    component?.destroy();
    component = null;
    session.destroy();
  });
  function render() {
    component = new Watches({
      session,
    });
    flush(component);
    return component;
  }
  it("says so when no kernel is running", async () => {
    session.setProvider(fakeProvider(null));
    render();
    await settle();
    assert.ok(component.element.textContent.includes("No kernel running"));
  });
  it("renders one view per watch, each with its history", async () => {
    session.setProvider(fakeProvider(fakeKernel()));
    await settle();
    render();
    await settle();
    session.storeFor().createWatch().setCode("df");
    await settle();
    session.storeFor().createWatch();
    await settle();
    flush(component);
    await settle();
    assert.equal(component.element.querySelectorAll(".watch-view").length, 2);
    assert.equal(component.element.querySelectorAll(".history").length, 2);
  });
  it("restores the empty body after the last watch while keeping Add watch reachable", async () => {
    session.setProvider(fakeProvider(fakeKernel()));
    await settle();
    render();
    const empty = () => component.element.querySelector(".panel-empty-state");
    assert.equal(empty().textContent, "No watches to display.");
    assert.equal(empty().contains(component.element.querySelector("button")), false);
    const store = session.storeFor();
    component.element.querySelector("button").click();
    flush(component);
    await settle();
    assert.equal(empty(), null);
    assert.notEqual(component.element.querySelector(".watch-view"), null);
    store.removeWatchByRef(store.watches[0]);
    flush(component);
    assert.equal(empty().textContent, "No watches to display.");
    assert.ok(component.element.querySelector("button").textContent.includes("Add watch"));
  });
  it("keeps the real watch editor attached across a patch", async () => {
    session.setProvider(fakeProvider(fakeKernel()));
    await settle();
    render();
    await settle();
    session.storeFor().createWatch();
    flush(component);
    await settle();
    const attached = component.element.querySelector(".watch-editor-container lumine-text-editor");
    assert.ok(attached);
    flush(component);
    await settle();
    assert.equal(
      component.element.querySelector(".watch-editor-container lumine-text-editor"),
      attached,
    );
  });
});
describe("watches pane teardown", () => {
  // A pane drops an item only when the item tells it so; losing a service
  // destroys the item directly rather than through `pane.destroyItem`.
  it("leaves no tab behind when destroyed directly", async () => {
    const session = new WatchesSession();
    const item = new WatchesPane(session);
    const pane = lumine.workspace.getRightDock().getActivePane();
    pane.addItem(item);
    await settle();
    assert.ok(pane.getItems().includes(item));
    item.destroy();
    await settle();
    assert.ok(!pane.getItems().includes(item));
    session.destroy();
    await settle();
  });
  it("survives being destroyed twice", async () => {
    const session = new WatchesSession();
    const item = new WatchesPane(session);
    item.destroy();
    await settle();
    assert.doesNotThrow(() => item.destroy());
    session.destroy();
    await settle();
  });
});
