const { CompositeDisposable, Disposable, ServiceSelection } = require("lumine");
const WatchesSession = require("./watches-session");
const { autocompleteConsumer } = require("./autocomplete");

const WATCHES_URI = "lumine://jupyter-watches";

let subscriptions = null;
let contextSelection = null;
let kernelSelection = null;
let outputConnections = new Set();
let session = null;
let pane = null;

function initialPackageBatchPending() {
  const packages = lumine.packages;
  return Boolean(
    packages?.activatePromise ||
    (packages?.hasLoadedInitialPackages?.() && !packages?.hasActivatedInitialPackages?.()),
  );
}

// Workspace deserialization precedes initial package activation. Build the
// session in Lumine's pre-activation hook so the restored pane and the later
// command/service registrations keep talking to the same object.
function initialize() {
  session ??= new WatchesSession();
}

function activate() {
  initialize();
  contextSelection = new ServiceSelection();
  kernelSelection = new ServiceSelection();
  subscriptions = new CompositeDisposable(
    contextSelection,
    kernelSelection,
    session.onDidChangeCurrentKernel(() => lumine.commands.invalidateAvailability()),
    lumine.commands.add("lumine-workspace", {
      "jupyter-watches:toggle": () => lumine.workspace.toggleDockItem(getPane()),
      "jupyter-watches:toggle-focus": () => toggleFocus(),
    }),
    lumine.commands.add("lumine-text-editor:not([mini])", {
      "jupyter-watches:add": {
        description: "Watch the expression under the cursor as the kernel runs.",
        isAvailable: (event) => {
          const editor = lumine.workspace.getTextEditorForElement(event?.target, {
            includeMini: false,
          });
          return Boolean(
            editor &&
            currentKernelProvider()?.peekKernelState?.({
              item: event.context?.item ?? editor,
              editor,
              window: event.context?.window,
            }),
          );
        },
        didDispatch: (event) => addWatch(event),
      },
    }),
    // remove acts on the watch editor it was dispatched from, so it stays where
    // that editor is and is not in a menu.
    lumine.commands.add("lumine-text-editor.watch-input:not([mini])", {
      "jupyter-watches:remove": {
        description: "Stop watching the selected expression.",
        didDispatch: (event) => removeWatch(event),
      },
    }),
    lumine.workspace.addOpener((uri) => (uri === WATCHES_URI ? getPane() : undefined)),
    new Disposable(() => destroyPane()),
    new Disposable(() => {
      session?.destroy();
      session = null;
    }),
  );
}

// Reveal and focus the pane, or hand focus back to the centre when it already
// has it. This is what the keystroke binds rather than `toggle`: pressing it a
// second time should return you to your work, not hide a pane you are looking
// at. jupyter-monitor and jupyter-inspector use the same shape.
function toggleFocus() {
  const item = getPane();
  if (item.element.contains(item.element.ownerDocument.activeElement)) {
    lumine.workspace.getCenter().activate();
  } else {
    lumine.workspace.showDockItem(item, { focus: true })?.focus?.();
  }
}

function deactivate() {
  subscriptions?.dispose();
  subscriptions = null;
  contextSelection = null;
  kernelSelection = null;
  for (const edge of outputConnections) edge.service = null;
  outputConnections.clear();
  outputConnections = new Set();
  // Cover a pane restored before activation even if startup is interrupted.
  destroyPane();
  session?.destroy();
  session = null;
  autocompleteConsumer.revoke();
}

function consumeJupyterContext(service, delivery) {
  return contextSelection?.add(service, delivery) ?? new Disposable();
}

function currentKernelProvider() {
  return kernelSelection?.current ?? null;
}

function reconcileKernelProvider(selection = kernelSelection, connectedSession = session) {
  if (!connectedSession || selection !== kernelSelection || connectedSession !== session) return;
  const provider = currentKernelProvider();
  connectedSession.setProvider(
    provider,
    () => selection === kernelSelection && currentKernelProvider() === provider,
  );
}

function consumeJupyterKernel(provider, delivery) {
  const selection = kernelSelection;
  if (!selection) return new Disposable();
  const connectedSession = session;
  const edge = selection.add(provider, delivery);
  const connect = () => reconcileKernelProvider(selection, connectedSession);
  const refresh = () => {
    if (selection !== kernelSelection) return;
    if (selection.current && initialPackageBatchPending()) queueMicrotask(connect);
    else connect();
  };
  refresh();
  return new Disposable(() => {
    edge.dispose();
    refresh();
  });
}

function consumeJupyterOutput(service) {
  initialize();
  const connectedSession = session;
  const connections = outputConnections;
  const edge = { service };
  connections.add(edge);
  const refresh = () => {
    if (session !== connectedSession || outputConnections !== connections) return;
    connectedSession.setOutputService(Array.from(connections).at(-1)?.service ?? null);
  };
  refresh();
  return new Disposable(() => {
    connections.delete(edge);
    edge.service = null;
    refresh();
  });
}

function consumeAutocompleteWatchEditor(service) {
  return autocompleteConsumer.consume(service);
}

function adoptPane(item) {
  pane = item;
  item.onDidDestroy(() => {
    if (pane === item) {
      pane = null;
    }
  });
  return item;
}

function getPane() {
  initialize();
  if (pane && !pane.destroyed) {
    return pane;
  }

  const existing = lumine.workspace.getPaneItems().find((item) => item.getURI?.() === WATCHES_URI);
  if (existing) {
    return adoptPane(existing);
  }

  require("@lumine-code/etch").setScheduler(lumine.views);
  const WatchesPane = require("./watches-pane");
  return adoptPane(new WatchesPane(session));
}

function destroyPane() {
  const items = lumine.workspace.getPaneItems().filter((item) => item.getURI?.() === WATCHES_URI);
  if (pane && !items.includes(pane)) {
    items.push(pane);
  }
  for (const item of items) {
    item.destroy();
  }
  pane = null;
}

function deserializeWatchesPane() {
  return getPane();
}

/**
 * Watch the editor's selection, or add an empty watch to type into. The
 * focused editor comes from the context service, so a notebook's cell editors —
 * which the workspace does not report — are found too.
 */
function addWatch(event) {
  const connectedSession = session;
  if (!connectedSession) return;
  const editor =
    contextSelection?.current?.getFocusedEditor(event) ??
    lumine.workspace.getTextEditorForElement(event?.target, { includeMini: false });
  if (!editor || session !== connectedSession) return;
  reconcileKernelProvider(kernelSelection, connectedSession);
  const provider = currentKernelProvider();
  const current = connectedSession.captureProvider(provider);
  if (!current()) return;
  const kernel = provider?.getKernelForEditor(editor);
  if (!current()) return;
  const store = connectedSession.storeFor(kernel);
  if (!store) {
    lumine.notifications.addWarning("jupyter-watches", {
      description: "No running kernel to watch on.",
    });
    return;
  }

  connectedSession.setKernel(kernel);
  if (!current() || store.destroyed) return;
  lumine.workspace.showDockItem(getPane());
  if (current() && !store.destroyed) store.addWatchFromEditor(editor);
}

/** Remove the watch whose editor dispatched the command. */
function removeWatch(event) {
  const editor = event?.currentTarget?.getModel?.() || event?.target?.getModel?.();
  if (!editor) {
    return;
  }

  // The active kernel's store first, then the rest: the command can fire from
  // a watch editor that belongs to a kernel that is no longer current.
  const stores = [session.storeFor(), ...session.allStores()].filter(Boolean);
  for (const store of stores) {
    if (store.removeWatchForEditor(editor)) {
      return;
    }
  }
}

module.exports = {
  provideMcpTools() {
    return require("./mcp-tools").createTools(() => session, currentKernelProvider);
  },
  provideBackgroundTips() {
    return {
      packageName: "jupyter-watches",
      tips: [
        "You can watch the selected expression re-evaluate after every run with {{ 'jupyter-watches:add' | keystroke }}",
      ],
    };
  },

  initialize,
  activate,
  deactivate,
  deserializeWatchesPane,
  consumeJupyterKernel,
  consumeJupyterContext,
  consumeJupyterOutput,
  consumeAutocompleteWatchEditor,
  WATCHES_URI,
  // The specs drive the session directly; nothing else should reach for it.
  getSession: () => session,
};
