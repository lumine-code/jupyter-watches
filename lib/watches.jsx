/** @jsx etch.dom */
const etch = require("@lumine-code/etch");
const { CompositeDisposable } = require("lumine");
const Watch = require("./watch");

const WATCHES_URI = "lumine://jupyter-watches";

function renderEmptyMessage(lines) {
  return (
    <background-tips>
      <ul className="centered background-message">{lines}</ul>
    </background-tips>
  );
}

/** The current kernel's watches, with a button to add another. */
class Watches {
  constructor({ session }) {
    this.session = session;
    this.watchesSubscription = null;

    etch.initialize(this);

    this.disposables = new CompositeDisposable(
      this.session.onDidChangeCurrentKernel(() => this.watchCurrentKernel()),
      this.session.onDidChangeOutput(() => etch.update(this)),
    );

    this.watchCurrentKernel();
  }

  get watchesStore() {
    return this.session.storeFor();
  }

  // Watches belong to a kernel, so the subscription moves with the session's.
  watchCurrentKernel() {
    this.watchesSubscription?.dispose();
    const kernel = this.session.kernel;
    if (
      this.previousKernel &&
      !kernel &&
      this.session.provider &&
      !lumine.config.get("jupyter-watches.keepOpen")
    ) {
      lumine.workspace.hide(WATCHES_URI);
    }
    this.previousKernel = kernel;
    const watchesStore = this.watchesStore;
    this.watchesSubscription = watchesStore
      ? watchesStore.onDidUpdate(() => etch.update(this))
      : null;
    etch.update(this);
  }

  handleRemoveWatch = (watch) => {
    this.watchesStore?.removeWatchByRef(watch);
  };

  getOutputService = () => this.session.outputService;

  render() {
    const watchesStore = this.watchesStore;

    if (!watchesStore) {
      return (
        <div
          className="sidebar watch-sidebar panel-empty-state"
          attributes={{ "data-scrollbar": "auto", "data-scroll-wheel": "" }}
        >
          {renderEmptyMessage([
            <li>
              {this.session.provider === null ? "Kernel service unavailable" : "No kernel running"}
            </li>,
          ])}
        </div>
      );
    }

    return (
      <div
        className={`sidebar watch-sidebar${watchesStore.watches.length ? "" : " watch-sidebar-empty"}`}
        attributes={{ "data-scrollbar": "auto", "data-scroll-wheel": "" }}
      >
        {watchesStore.watches.length === 0 ? (
          <div className="panel-empty-state">
            {renderEmptyMessage([<li>No watches to display.</li>])}
          </div>
        ) : null}
        {watchesStore.watches.map((watch) => (
          <Watch
            key={watch.id}
            store={watch}
            getOutputService={this.getOutputService}
            registerEditor={(editor) => watchesStore.registerEditor(watch, editor)}
            onRemove={this.handleRemoveWatch}
          />
        ))}
        <div className="btn-group">
          <button
            className="btn btn-primary icon icon-plus"
            onClick={() => watchesStore.addWatch()}
          >
            Add watch
          </button>
        </div>
      </div>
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
