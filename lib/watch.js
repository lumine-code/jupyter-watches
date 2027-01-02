const InputBudget = require("./input-budget");
const etch = require("@lumine-code/etch");
const { dom } = etch;
const { CompositeDisposable } = require("lumine");
const { autocompleteConsumer } = require("./autocomplete");

/** One watch: its expression editor, its controls, and its value history. */
class Watch {
  constructor({ store, getOutputService, onRemove, registerEditor, isVisible = () => true }) {
    this.store = store;
    this.isVisible = isVisible;
    this.getOutputService = getOutputService;
    this.onRemove = onRemove;
    etch.initialize(this);

    this.editor = lumine.workspace.buildTextEditor({
      softWrapped: true,
      lineNumberGutterVisible: false,
    });
    this.editor.setText(store.codeSource);
    if (store.kernel.grammar)
      lumine.grammars.assignLanguageMode(this.editor.getBuffer(), store.kernel.grammar.scopeName);
    this.editor.element.classList.add("watch-input");
    this.editor.element.setAttribute("input", "");
    this.refs.editorContainer.appendChild(this.editor.element);
    this.budget = new InputBudget(this.editor, this.refs.editorContainer, {
      limit: 64 * 1024,
      label: "Watch expression",
    });
    autocompleteConsumer.watchPanelEditor(this.editor);
    this.source = store.codeSource;
    const sync = () => {
      if (this.source !== store.codeSource) {
        this._settingText = true;
        try {
          this.source = store.codeSource;
          this.budget.sync(this.source);
        } finally {
          this._settingText = false;
        }
      }
      if (store.focusRequested) {
        store.focusRequested = false;
        this.editor.element.focus();
      }
      // Editing the expression leaves both the rendered value and its
      // history alone. A running rich widget must not be remounted per key.
      if (
        this.watching !== store.isWatching ||
        this.invalid !== Boolean(store.codeError) ||
        this.generation !== store.kernel.generation
      )
        this.refresh();
    };
    this.blur = (event) => {
      if (
        store.isWatching &&
        !this.element.contains(event?.relatedTarget) &&
        store.code !== store.lastEvaluatedCode
      )
        store.run();
    };
    this.editor.element.addEventListener("blur", this.blur);
    this.disposables = new CompositeDisposable(
      store.onDidUpdate(sync),
      store.outputStore.onDidUpdate(() => this.refresh()),
      this.editor.getBuffer().onDidChangeText(() => {
        if (this._settingText) return;
        this.budget.validate();
        this.source = this.editor.getBuffer().getTextSnapshot();
        store.setCode(this.source);
      }),
      lumine.commands.add(this.editor.element, { "core:confirm": () => this.handleRun() }),
      lumine.commands.add(this.refs.history, {
        "core:move-left": () => store.outputStore.decrementIndex(),
        "core:move-right": () => store.outputStore.incrementIndex(),
      }),
    );
    const registration = registerEditor?.(this.editor);
    if (registration) this.disposables.add(registration);
    sync();
  }

  handleRun = () => {
    if (!this.budget.validate()) return;
    if (!this.store.isWatching) {
      this.store.toggleWatching();
    } else {
      this.store.run();
    }
  };

  handlePause = () => {
    if (this.store.isWatching) {
      this.store.toggleWatching();
    }
  };

  handleClear = () => {
    this.store.outputStore.clear();
  };

  handleRemove = () => {
    this.onRemove?.(this.store);
  };

  render() {
    const history = this.store.outputStore;
    const outputs = history.selectedOutputs;
    const outputService = this.getOutputService?.();
    this.outputService = outputService;
    this.watching = this.store.isWatching;
    this.invalid = Boolean(this.store.codeError);
    this.generation = this.store.kernel.generation;
    this.dirty = false;

    return dom(
      "div",
      { className: "watch-view" },
      dom(
        "div",
        { className: "watch-toolbar" },
        dom("button", {
          type: "button",
          className: `btn btn-xs icon ${lumine.icons.classNameFor("playback-play")} watch-run-btn native-key-bindings`,
          onClick: this.handleRun,
          title: "Run watch",
          attributes: { "aria-label": "Run watch" },
          disabled: this.store.isWatching || Boolean(this.store.codeError),
        }),
        dom("button", {
          type: "button",
          className: `btn btn-xs icon ${lumine.icons.classNameFor("playback-pause")} watch-pause-btn native-key-bindings`,
          onClick: this.handlePause,
          title: "Pause watching",
          attributes: { "aria-label": "Pause watching" },
          disabled: !this.store.isWatching,
        }),
        dom("button", {
          type: "button",
          className: `btn btn-xs icon ${lumine.icons.classNameFor("trashcan")} watch-clear-btn native-key-bindings`,
          onClick: this.handleClear,
          title: "Clear output",
          attributes: { "aria-label": "Clear output" },
        }),
        dom("button", {
          type: "button",
          className: `btn btn-xs icon ${lumine.icons.classNameFor("x")} watch-remove-btn native-key-bindings`,
          onClick: this.handleRemove,
          title: "Remove watch",
          attributes: { "aria-label": "Remove watch" },
        }),
      ),
      dom("div", { className: "watch-editor-container", ref: "editorContainer" }),
      dom(
        "div",
        { className: "history output-area", ref: "history" },
        history.length > 0
          ? dom(
              "div",
              { className: "slider" },
              dom(
                "div",
                { className: "current-output" },
                dom("button", {
                  type: "button",
                  className: `btn btn-xs icon ${lumine.icons.classNameFor("chevron-left")} native-key-bindings`,
                  onClick: () => history.decrementIndex(),
                  title: "Previous run",
                  attributes: { "aria-label": "Previous run" },
                }),
                dom("span", null, String(history.index + 1), "/", String(history.length)),
                dom("button", {
                  type: "button",
                  className: `btn btn-xs icon ${lumine.icons.classNameFor("chevron-right")} native-key-bindings`,
                  onClick: () => history.incrementIndex(),
                  title: "Next run",
                  attributes: { "aria-label": "Next run" },
                }),
              ),
              dom("input", {
                className: "input-range",
                type: "range",
                min: "0",
                max: String(history.length - 1),
                value: String(history.index),
                onChange: (event) => history.setIndex(Number(event.target.value)),
              }),
            )
          : null,
        dom(
          "div",
          {
            className: "multiline-container native-key-bindings",
            tabIndex: -1,
            style: {
              fontSize: `${lumine.config.get("jupyter-repl.outputAreaFontSize") || lumine.config.get("editor.fontSize")}px`,
            },
            attributes: {
              "data-scrollbar": "auto",
              "data-scroll-wheel": "",
              "data-wrap-output": String(lumine.config.get("jupyter-repl.wrapOutput") ?? true),
            },
          },
          outputs.map((output) =>
            outputService
              ? outputService.renderDisplay(outputService.normalizeOutput(output), {
                  kernel: this.store.kernel,
                  kernelGeneration: history.selectedKernelGeneration,
                })
              : dom(
                  "pre",
                  null,
                  output.output_type === "stream"
                    ? Array.isArray(output.text)
                      ? output.text.join("")
                      : output.text
                    : output.output_type === "error"
                      ? `${output.ename}: ${output.evalue}`
                      : output.data?.["text/plain"] || "Rich output requires the Jupyter renderer.",
                ),
          ),
        ),
      ),
    );
  }

  refresh() {
    this.dirty = true;
    if (this.isVisible()) return etch.update(this);
  }

  update({ getOutputService, onRemove }) {
    this.getOutputService = getOutputService;
    this.onRemove = onRemove;
    if (this.dirty || this.outputService !== this.getOutputService?.()) return etch.update(this);
  }

  destroy() {
    this.disposables.dispose();
    this.editor.element.removeEventListener("blur", this.blur);
    this.budget.dispose();
    this.editor.destroy();
    return etch.destroySync(this);
  }
}

module.exports = Watch;
