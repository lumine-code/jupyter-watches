const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { createOutputAccumulator } = require("../helpers/request-fixture");
const path = require("path");
const manifest = require("../../package.json");
let main;
let WatchesSession;
let WatchesPane;
const DESERIALIZER = "jupyter-watches/WatchesPane";
function fakeKernel() {
  return {
    displayName: "Python 3",
    language: "python",
    grammar: {
      name: "Python",
      scopeName: "source.python",
    },
    onDidBecomeIdle: () => ({
      dispose() {},
    }),
    generation: 0,
    onDidChangeGeneration: () => ({
      dispose() {},
    }),
  };
}
function fakeProvider(kernel) {
  let disposedSubscriptions = 0;
  return {
    get disposedSubscriptions() {
      return disposedSubscriptions;
    },
    getActiveKernel: () => kernel,
    onDidChangeKernel: () => ({
      dispose: () => disposedSubscriptions++,
    }),
    onDidRemoveKernel: () => ({
      dispose: () => disposedSubscriptions++,
    }),
  };
}
function fakeOutputService() {
  return {
    createOutputAccumulator,
  };
}

// A restored dock item is deserialized before the package's activation and
// consumed services. Its session must therefore exist early and survive the
// subsequent activate() call.
describe("restoring the Watches pane", () => {
  let loadedPackage = null;
  beforeEach(() => {
    main = require("../../lib/main");
    WatchesSession = require("../../lib/watches-session");
    WatchesPane = require("../../lib/watches-pane");
  });
  afterEach(async () => {
    if (loadedPackage && lumine.packages.isPackageActive(loadedPackage.name)) {
      await lumine.packages.deactivatePackage(loadedPackage.name);
    } else {
      main.deactivate();
    }
    if (loadedPackage && lumine.packages.isPackageLoaded(loadedPackage.name)) {
      await lumine.packages.unloadPackage(loadedPackage.name);
    }
    loadedPackage = null;
  });
  it("adopts the session's restored item once without scanning unrelated tabs", (t) => {
    main.initialize();
    const workspace = lumine.workspace;
    const item = new WatchesPane(main.getSession());
    workspace.getRightDock().getActivePane().addItem(item);
    const scan = t.mock.method(workspace, "getPaneItems");
    const lookup = t.mock.method(workspace, "getPaneItemsForURI");
    assert.equal(main.deserializeWatchesPane(), item);
    assert.equal(main.deserializeWatchesPane(), item);
    assert.deepEqual(
      lookup.mock.calls.map((call) => call.arguments),
      [[main.WATCHES_URI]],
    );
    assert.equal(scan.mock.callCount(), 0);
    main.deactivate();
    assert.equal(item.isDestroyed(), true);
    assert.equal(workspace.paneForItem(item), undefined);
  });

  it("does not adopt or destroy a different session's item with the same URI", () => {
    const other = new WatchesSession();
    const item = new WatchesPane(other);
    try {
      lumine.workspace.getLeftDock().getActivePane().addItem(item);
      const current = main.deserializeWatchesPane();
      assert.notEqual(current, item);
      main.deactivate();
      assert.equal(current.isDestroyed(), true);
      assert.equal(item.isDestroyed(), false);
    } finally {
      item.destroy();
      other.destroy();
    }
  });

  it("retains a new session opened during the previous session's teardown", (t) => {
    main.activate();
    const item = main.deserializeWatchesPane();
    lumine.workspace.getRightDock().getActivePane().addItem(item);
    const previous = main.consumeAutocompleteWatchEditor(() => null);
    const service = t.mock.fn();
    let replacement;
    item.onDidDestroy(() => {
      replacement = main.deserializeWatchesPane();
      main.consumeAutocompleteWatchEditor(service);
    });
    main.deactivate();
    previous.dispose();
    assert.equal(require("../../lib/autocomplete").autocompleteConsumer.watchEditor, service);
    assert.equal(item.session.destroyed, true);
    assert.equal(main.getSession(), replacement.session);
    assert.notEqual(replacement.session, item.session);
    assert.equal(main.deserializeWatchesPane(), replacement);
    assert.equal(replacement.isDestroyed(), false);
  });

  it("releases the tab and session even when the component fails during cleanup", (t) => {
    main.activate();
    const item = main.deserializeWatchesPane();
    lumine.workspace.getRightDock().getActivePane().addItem(item);
    const destroy = item.component.destroy.bind(item.component);
    t.mock.method(item.component, "destroy", () => {
      destroy();
      throw new Error("component cleanup failed");
    });
    assert.throws(
      () => main.deactivate(),
      (error) => error instanceof Error && error.message === "component cleanup failed",
    );
    assert.equal(item.session.destroyed, true);
    assert.equal(item.emitter.disposed, true);
    assert.equal(lumine.workspace.paneForItem(item), undefined);
  });

  it("declares the deserializer method named by its serialized state", () => {
    assert.equal(manifest.deserializers[DESERIALIZER], "deserializeWatchesPane");
    assert.equal(typeof main.deserializeWatchesPane, "function");
  });
  it("serializes only the pane's identity", () => {
    main.initialize();
    const item = main.deserializeWatchesPane();
    assert.deepEqual(item.serialize(), {
      deserializer: DESERIALIZER,
    });
    assert.equal(item.getDefaultLocation(), "right");
    assert.deepEqual(item.getAllowedLocations(), ["right", "left"]);
  });
  it("round-trips through the manifest-registered proxy before activation", (t) => {
    const sourceSession = new WatchesSession();
    const source = new WatchesPane(sourceSession);
    const state = source.serialize();
    source.destroy();
    sourceSession.destroy();
    t.mock.method(lumine.packages, "hasActivatedInitialPackages", () => false);
    loadedPackage = lumine.packages.loadPackage(path.resolve(__dirname, "../.."));
    const restored = lumine.deserializers.deserialize(state);
    main = loadedPackage.mainModule;
    assert.ok(restored);
    assert.deepEqual(restored.serialize(), state);
    assert.equal(restored.component.session, main.getSession());
    assert.equal(loadedPackage.mainInitialized, true);
    assert.equal(loadedPackage.mainActivated, false);
  });
  it("keeps the restored pane and its session when activation follows", () => {
    main.initialize();
    const restored = main.deserializeWatchesPane();
    const initializedSession = main.getSession();
    main.activate();
    assert.equal(main.getSession(), initializedSession);
    assert.equal(restored.component.session, initializedSession);
    assert.equal(main.deserializeWatchesPane(), restored);
  });
  it("wires late kernel and output services into the restored session", async () => {
    main.initialize();
    const restored = main.deserializeWatchesPane();
    const initializedSession = main.getSession();
    main.activate();
    assert.equal(
      await lumine.workspace.open(main.WATCHES_URI, {
        searchAllPanes: true,
      }),
      restored,
    );
    const kernel = fakeKernel();
    const provider = fakeProvider(kernel);
    const outputService = fakeOutputService();
    const kernelConnection = main.consumeJupyterKernel(provider);
    const outputConnection = main.consumeJupyterOutput(outputService);
    assert.equal(main.getSession(), initializedSession);
    assert.equal(restored.component.session, initializedSession);
    assert.equal(initializedSession.provider, provider);
    assert.equal(initializedSession.outputService, outputService);
    assert.equal(initializedSession.storeFor().kernel, kernel);
    outputConnection.dispose();
    assert.notEqual(restored.destroyed, true);
    assert.ok(lumine.workspace.getPaneItems().includes(restored));
    kernelConnection.dispose();
    assert.equal(provider.disposedSubscriptions, 2);
  });
  it("keeps the restored tab when the late kernel provider goes away", async () => {
    main.initialize();
    const restored = main.deserializeWatchesPane();
    main.activate();
    assert.equal(
      await lumine.workspace.open(main.WATCHES_URI, {
        searchAllPanes: true,
      }),
      restored,
    );
    const provider = fakeProvider(fakeKernel());
    const kernelConnection = main.consumeJupyterKernel(provider);
    const outputConnection = main.consumeJupyterOutput(fakeOutputService());
    kernelConnection.dispose();
    assert.equal(provider.disposedSubscriptions, 2);
    assert.notEqual(restored.destroyed, true);
    assert.ok(lumine.workspace.getPaneItems().includes(restored));
    outputConnection.dispose();
  });
  it("creates a new singleton after the restored pane is closed", () => {
    main.initialize();
    const first = main.deserializeWatchesPane();
    first.destroy();
    assert.notEqual(main.deserializeWatchesPane(), first);
  });
  it("destroys the restored component and session once on deactivation", (t) => {
    main.initialize();
    const item = main.deserializeWatchesPane();
    const session = main.getSession();
    t.mock.method(item.component, "destroy");
    t.mock.method(session, "destroy");
    main.activate();
    main.deactivate();
    assert.equal(item.component.destroy.mock.callCount(), 1);
    assert.equal(session.destroy.mock.callCount(), 1);
  });
});
