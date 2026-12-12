const { createOutputAccumulator } = require("./request-fixture");
const path = require("path");
const manifest = require("../package.json");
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
    main = require("../lib/main");
    WatchesSession = require("../lib/watches-session");
    WatchesPane = require("../lib/watches-pane");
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
  it("adopts the session's restored item once without scanning unrelated tabs", () => {
    main.initialize();
    const workspace = lumine.workspace;
    const item = new WatchesPane(main.getSession());
    workspace.getRightDock().getActivePane().addItem(item);
    const scan = spyOn(workspace, "getPaneItems").and.callThrough();
    const lookup = spyOn(workspace, "getPaneItemsForURI").and.callThrough();
    expect(main.deserializeWatchesPane()).toBe(item);
    expect(main.deserializeWatchesPane()).toBe(item);
    expect(lookup).toHaveBeenCalledOnceWith(main.WATCHES_URI);
    expect(scan).not.toHaveBeenCalled();
    main.deactivate();
    expect(item.isDestroyed()).toBeTrue();
    expect(workspace.paneForItem(item)).toBeUndefined();
  });

  it("does not adopt or destroy a different session's item with the same URI", () => {
    const other = new WatchesSession();
    const item = new WatchesPane(other);
    try {
      lumine.workspace.getLeftDock().getActivePane().addItem(item);
      const current = main.deserializeWatchesPane();
      expect(current).not.toBe(item);
      main.deactivate();
      expect(current.isDestroyed()).toBeTrue();
      expect(item.isDestroyed()).toBeFalse();
    } finally {
      item.destroy();
      other.destroy();
    }
  });

  it("retains a new session opened during the previous session's teardown", () => {
    main.activate();
    const item = main.deserializeWatchesPane();
    lumine.workspace.getRightDock().getActivePane().addItem(item);
    const previous = main.consumeAutocompleteWatchEditor(() => null);
    const service = jasmine.createSpy("watch editor");
    let replacement;
    item.onDidDestroy(() => {
      replacement = main.deserializeWatchesPane();
      main.consumeAutocompleteWatchEditor(service);
    });
    main.deactivate();
    previous.dispose();
    expect(require("../lib/autocomplete").autocompleteConsumer.watchEditor).toBe(service);
    expect(item.session.destroyed).toBeTrue();
    expect(main.getSession()).toBe(replacement.session);
    expect(replacement.session).not.toBe(item.session);
    expect(main.deserializeWatchesPane()).toBe(replacement);
    expect(replacement.isDestroyed()).toBeFalse();
  });

  it("releases the tab and session even when the component fails during cleanup", () => {
    main.activate();
    const item = main.deserializeWatchesPane();
    lumine.workspace.getRightDock().getActivePane().addItem(item);
    const destroy = item.component.destroy.bind(item.component);
    spyOn(item.component, "destroy").and.callFake(() => {
      destroy();
      throw new Error("component cleanup failed");
    });
    expect(() => main.deactivate()).toThrowError("component cleanup failed");
    expect(item.session.destroyed).toBeTrue();
    expect(item.emitter.disposed).toBeTrue();
    expect(lumine.workspace.paneForItem(item)).toBeUndefined();
  });

  it("declares the deserializer method named by its serialized state", () => {
    expect(manifest.deserializers[DESERIALIZER]).toBe("deserializeWatchesPane");
    expect(typeof main.deserializeWatchesPane).toBe("function");
  });
  it("serializes only the pane's identity", () => {
    main.initialize();
    const item = main.deserializeWatchesPane();
    expect(item.serialize()).toEqual({
      deserializer: DESERIALIZER,
    });
    expect(item.getDefaultLocation()).toBe("right");
    expect(item.getAllowedLocations()).toEqual(["right", "left"]);
  });
  it("round-trips through the manifest-registered proxy before activation", () => {
    const sourceSession = new WatchesSession();
    const source = new WatchesPane(sourceSession);
    const state = source.serialize();
    source.destroy();
    sourceSession.destroy();
    spyOn(lumine.packages, "hasActivatedInitialPackages").and.returnValue(false);
    loadedPackage = lumine.packages.loadPackage(path.resolve(__dirname, ".."));
    const restored = lumine.deserializers.deserialize(state);
    main = loadedPackage.mainModule;
    expect(restored).toBeTruthy();
    expect(restored.serialize()).toEqual(state);
    expect(restored.component.session).toBe(main.getSession());
    expect(loadedPackage.mainInitialized).toBe(true);
    expect(loadedPackage.mainActivated).toBe(false);
  });
  it("keeps the restored pane and its session when activation follows", () => {
    main.initialize();
    const restored = main.deserializeWatchesPane();
    const initializedSession = main.getSession();
    main.activate();
    expect(main.getSession()).toBe(initializedSession);
    expect(restored.component.session).toBe(initializedSession);
    expect(main.deserializeWatchesPane()).toBe(restored);
  });
  it("wires late kernel and output services into the restored session", async () => {
    main.initialize();
    const restored = main.deserializeWatchesPane();
    const initializedSession = main.getSession();
    main.activate();
    expect(
      await lumine.workspace.open(main.WATCHES_URI, {
        searchAllPanes: true,
      }),
    ).toBe(restored);
    const kernel = fakeKernel();
    const provider = fakeProvider(kernel);
    const outputService = fakeOutputService();
    const kernelConnection = main.consumeJupyterKernel(provider);
    const outputConnection = main.consumeJupyterOutput(outputService);
    expect(main.getSession()).toBe(initializedSession);
    expect(restored.component.session).toBe(initializedSession);
    expect(initializedSession.provider).toBe(provider);
    expect(initializedSession.outputService).toBe(outputService);
    expect(initializedSession.storeFor().kernel).toBe(kernel);
    outputConnection.dispose();
    expect(restored.destroyed).not.toBe(true);
    expect(lumine.workspace.getPaneItems()).toContain(restored);
    kernelConnection.dispose();
    expect(provider.disposedSubscriptions).toBe(2);
  });
  it("keeps the restored tab when the late kernel provider goes away", async () => {
    main.initialize();
    const restored = main.deserializeWatchesPane();
    main.activate();
    expect(
      await lumine.workspace.open(main.WATCHES_URI, {
        searchAllPanes: true,
      }),
    ).toBe(restored);
    const provider = fakeProvider(fakeKernel());
    const kernelConnection = main.consumeJupyterKernel(provider);
    const outputConnection = main.consumeJupyterOutput(fakeOutputService());
    kernelConnection.dispose();
    expect(provider.disposedSubscriptions).toBe(2);
    expect(restored.destroyed).not.toBe(true);
    expect(lumine.workspace.getPaneItems()).toContain(restored);
    outputConnection.dispose();
  });
  it("creates a new singleton after the restored pane is closed", () => {
    main.initialize();
    const first = main.deserializeWatchesPane();
    first.destroy();
    expect(main.deserializeWatchesPane()).not.toBe(first);
  });
  it("destroys the restored component and session once on deactivation", () => {
    main.initialize();
    const item = main.deserializeWatchesPane();
    const session = main.getSession();
    spyOn(item.component, "destroy").and.callThrough();
    spyOn(session, "destroy").and.callThrough();
    main.activate();
    main.deactivate();
    expect(item.component.destroy).toHaveBeenCalledTimes(1);
    expect(session.destroy).toHaveBeenCalledTimes(1);
  });
});
