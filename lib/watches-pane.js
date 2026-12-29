const { CompositeDisposable, Disposable, Emitter } = require("lumine");
const Watches = require("./watches");

const WATCHES_URI = "lumine://jupyter-watches";

class WatchesPane {
  constructor(session) {
    this.emitter = new Emitter();
    this.session = session;
    this.destroyed = false;
    this.element = document.createElement("div");
    this.element.classList.add("jupyter-watches");
    this.element.tabIndex = -1;

    this.component = new Watches({ session });
    this.element.appendChild(this.component.element);

    this.disposer = new CompositeDisposable(
      lumine.workspace.observeDockItemVisibility(this, (visible) =>
        this.component.setVisible(visible),
      ),
      new Disposable(() => this.component.destroy()),
      new Disposable(() => this.element.remove()),
      new Disposable(() => this.emitter.emit("did-destroy")),
      this.emitter,
    );
  }

  getTitle = () => "Watches";
  getIconName = () => "eye-watch";
  getURI = () => WATCHES_URI;
  getSingletonKey = () => "jupyter-watches:main";
  isDestroyed = () => this.destroyed;
  getDefaultLocation = () => "right";
  getAllowedLocations = () => ["right", "left"];

  getJupyterKernel() {
    return this.session.kernel || null;
  }
  onDidChangeJupyterKernel(callback) {
    return this.session.onDidChangeCurrentKernel(callback);
  }

  serialize() {
    return { deserializer: "jupyter-watches/WatchesPane" };
  }

  focus = () => {
    const editor = this.element.querySelector("lumine-text-editor.watch-input");
    (editor || this.element).focus?.({ preventScroll: true });
  };

  /**
   * Notify the workspace when this item is destroyed directly.
   *
   * @param {Function} callback
   * @returns {Disposable}
   */
  onDidDestroy(callback) {
    return this.emitter.on("did-destroy", callback);
  }

  destroy() {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.disposer.dispose();
  }
}

module.exports = WatchesPane;
module.exports.WATCHES_URI = WATCHES_URI;
