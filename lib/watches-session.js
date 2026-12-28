const { CompositeDisposable, Disposable, Emitter, ServiceSelection } = require("lumine");

/**
 * What the panel sees: the active kernel, and one watches store per kernel.
 *
 * The stores used to hang off jupyter-repl's internal Kernel objects. This
 * package only ever holds the wrappers `jupyter.kernel` hands over, so it
 * keeps its own map keyed by wrapper and drops an entry when its kernel goes.
 */
class WatchesSession {
  #binding = { subscriptions: new CompositeDisposable(), isLive: () => true };
  #outputSelection = new ServiceSelection();
  #announcedOutputService = null;

  constructor() {
    this.emitter = new Emitter();
    this.provider = null;
    this.createAccumulator = null;
    this.kernel = null;
    this.stores = new Map();
  }

  /**
   * Invoke the callback whenever the active kernel changes, including to null.
   * @param {Function} callback
   * @returns {Disposable}
   */
  onDidChangeCurrentKernel(callback) {
    return this.emitter.on("did-change-kernel", callback);
  }

  captureProvider(provider) {
    const binding = this.#binding;
    return () =>
      !this.destroyed &&
      this.#binding === binding &&
      this.provider === provider &&
      binding.isLive();
  }

  setProvider(provider, isLive = () => true) {
    if (provider === this.provider || this.destroyed) return;
    const previous = this.#binding;
    const subscriptions = new CompositeDisposable();
    this.#binding = { subscriptions, isLive };
    this.provider = provider;
    this.kernel = null;
    const current = this.captureProvider(provider);
    this.clear();
    previous.subscriptions.dispose();
    if (!current()) return;
    if (provider) {
      const state = provider.onDidChangeKernelState?.(() => {
        if (current()) lumine.commands.invalidateAvailability();
      });
      if (state) subscriptions.add(state);
      if (!current()) return;
      subscriptions.add(
        provider.onDidChangeKernel((kernel) => {
          if (current()) this.setKernel(kernel);
        }),
      );
      if (!current()) return;
      subscriptions.add(
        provider.onDidRemoveKernel((kernel) => {
          if (current()) this.forget(kernel);
        }),
      );
    }
    if (!current()) return;
    const kernel = provider?.getActiveKernel() ?? null;
    if (!current()) return;
    this.kernel = kernel;
    this.emitter.emit("did-change-kernel", kernel);
  }

  get outputService() {
    return this.#outputSelection.current ?? null;
  }

  onDidChangeOutput(callback) {
    return this.emitter.on("did-change-output", callback);
  }

  consumeOutputService(service, delivery) {
    if (this.destroyed) return new Disposable();
    if (typeof service?.createOutputAccumulator !== "function")
      throw new TypeError("The output service must provide a pure accumulator factory.");
    const edge = this.#outputSelection.add(service, delivery);
    try {
      this.#refreshOutputService();
    } catch (error) {
      edge.dispose();
      this.#announcedOutputService = this.outputService;
      throw error;
    }
    return new Disposable(() => {
      edge.dispose();
      this.#refreshOutputService();
    });
  }

  #refreshOutputService() {
    if (this.destroyed) return;
    const outputService = this.outputService;
    // The hub retires a delivery before calling its cleanup. Repaint when the
    // live renderer differs from the one the panel was last notified about.
    if (outputService === this.#announcedOutputService) return;
    this.#announcedOutputService = outputService;
    const createAccumulator = outputService?.createOutputAccumulator;
    if (createAccumulator && createAccumulator !== this.createAccumulator) {
      this.createAccumulator = createAccumulator;
      for (const store of this.stores.values()) store.setAccumulatorFactory(createAccumulator);
    }
    this.emitter.emit("did-change-output");
  }

  setKernel(kernel) {
    if (kernel === this.kernel) {
      return;
    }
    this.kernel = kernel || null;
    this.emitter.emit("did-change-kernel", this.kernel);
  }

  /**
   * The watches store for a kernel, made on first ask. Null without a kernel
   * only when there is no running kernel. Rendering is optional.
   *
   * @param {JupyterKernel} [kernel] - Defaults to the active one
   * @returns {WatchesStore|null}
   */
  storeFor(kernel = this.kernel) {
    if (this.destroyed || !kernel) {
      return null;
    }
    if (!this.stores.has(kernel)) {
      // Service discovery can select a kernel without ever opening Watches.
      const WatchesStore = require("./watches-store");
      this.stores.set(kernel, new WatchesStore(kernel, this.createAccumulator));
    }
    return this.stores.get(kernel);
  }

  /** Every live store, for commands that search across kernels. */
  allStores() {
    return [...this.stores.values()];
  }

  forget(kernel) {
    this.stores.get(kernel)?.destroy();
    this.stores.delete(kernel);
    if (this.kernel === kernel) {
      this.setKernel(null);
    }
  }

  clear() {
    const stores = [...this.stores.values()];
    this.stores.clear();
    for (const store of stores) store.destroy();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.#binding.subscriptions.dispose();
    this.#outputSelection.dispose();
    this.#announcedOutputService = null;
    this.clear();
    this.provider = null;
    this.createAccumulator = null;
    this.setKernel(null);
    this.emitter.dispose();
  }
}

module.exports = WatchesSession;
