const etch = require("@lumine-code/etch");
const { dom } = etch;
const { CompositeDisposable } = require("lumine");
const Watch = require("./watch");

const WATCHES_URI = "lumine://jupyter-watches";

function renderEmptyMessage(lines) {
  return dom(
    "background-tips",
    null,
    dom("ul", { className: "centered background-message" }, lines),
  );
}

/** The current kernel's watches, with a button to add another. */
class Watches {
  constructor({ session }) {
    this.session = session;
    this.visible = true;
    this.watchesSubscription = null;
    this.previousKernel = session.kernel;
    this.bindWatches();

    etch.initialize(this);

    this.disposables = new CompositeDisposable(
      this.session.onDidChangeCurrentKernel(() => this.watchCurrentKernel()),
      this.session.onDidChangeOutput(() => etch.update(this)),
    );
  }

  isVisible = () => this.visible;

  setVisible(visible) {
    if (this.visible === visible) return;
    this.visible = visible;
    if (visible) {
      this.bindWatches();
      etch.updateSync(this);
    }
  }

  bindWatches() {
    const store = this.session.storeFor();
    if (this.watchesStore === store) return;
    this.watchesSubscription?.dispose();
    this.watchesStore = store;
    this.watchesSubscription = store?.onDidUpdate(() => etch.update(this));
  }

  // Keep evaluating existing watches while hidden. Do not mount new editors
  // or register idle listeners for every kernel visited in the meantime.
  watchCurrentKernel() {
    const kernel = this.session.kernel;
    const hide =
      this.previousKernel &&
      !kernel &&
      this.session.provider &&
      !lumine.config.get("jupyter-watches.keepOpen");
    this.previousKernel = kernel;
    if (this.visible) {
      this.bindWatches();
      etch.update(this);
    }
    if (hide) {
      const item = lumine.workspace.getPaneItemForURI(WATCHES_URI);
      if (item?.component === this) lumine.workspace.hide(item);
    }
  }

  handleRemoveWatch = (watch) => {
    this.watchesStore?.removeWatchByRef(watch);
  };

  getOutputService = () => this.session.outputService;

  render() {
    const watchesStore = this.watchesStore;

    if (!watchesStore || watchesStore.destroyed) {
      return dom(
        "div",
        {
          className: "sidebar watch-sidebar panel-empty-state",
          attributes: { "data-scrollbar": "auto", "data-scroll-wheel": "" },
        },
        renderEmptyMessage([
          dom(
            "li",
            null,
            this.session.provider === null ? "Kernel service unavailable" : "No kernel running",
          ),
        ]),
      );
    }

    return dom(
      "div",
      {
        className: `sidebar watch-sidebar${watchesStore.watches.length ? "" : " watch-sidebar-empty"}`,
        attributes: { "data-scrollbar": "auto", "data-scroll-wheel": "" },
      },
      watchesStore.watches.length === 0
        ? dom(
            "div",
            { className: "panel-empty-state" },
            renderEmptyMessage([dom("li", null, "No watches to display.")]),
          )
        : null,
      watchesStore.watches.map((watch) =>
        dom(Watch, {
          key: watch.id,
          store: watch,
          isVisible: this.isVisible,
          getOutputService: this.getOutputService,
          registerEditor: (editor) => watchesStore.registerEditor(watch, editor),
          onRemove: this.handleRemoveWatch,
        }),
      ),
      dom(
        "div",
        { className: "btn-group" },
        dom(
          "button",
          {
            className: `btn btn-primary icon ${lumine.icons.classNameFor("plus")}`,
            onClick: () => watchesStore.addWatch(),
          },
          "Add watch",
        ),
      ),
    );
  }

  update() {
    return etch.update(this);
  }

  destroy() {
    this.watchesSubscription?.dispose();
    this.disposables.dispose();
    return etch.destroySync(this);
  }
}

module.exports = Watches;
module.exports.WATCHES_URI = WATCHES_URI;
