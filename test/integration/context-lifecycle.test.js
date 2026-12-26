const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { Disposable } = require("lumine");
const { recordRequest, generationKernel, settle } = require("../helpers/request-fixture");
function kernel() {
  return generationKernel({
    language: "python",
    requests: [],
    request(specification) {
      return recordRequest(this, specification);
    },
    onDidBecomeIdle: () => new Disposable(),
  });
}
describe("jupyter-watches command context ownership", () => {
  let main;
  let editor;
  beforeEach(() => {
    main = require("../../lib/main");
    main.initialize();
    main.activate();
    editor = lumine.workspace.buildTextEditor();
    lumine.workspace.getElement().appendChild(editor.element);
  });
  afterEach(() => {
    main.deactivate();
    editor.destroy();
  });
  it("offers expression actions only inside a non-mini editor", () => {
    assert.equal(
      lumine.commands.canDispatch(lumine.workspace.getElement(), "jupyter-watches:add"),
      false,
    );
    assert.equal(lumine.commands.canDispatch(editor.element, "jupyter-watches:add"), false);
    const edge = main.consumeJupyterKernel({
      getActiveKernel: () => null,
      peekKernelState: () => ({ language: "python" }),
      onDidChangeKernel: () => new Disposable(),
      onDidRemoveKernel: () => new Disposable(),
    });
    assert.equal(lumine.commands.canDispatch(editor.element, "jupyter-watches:add"), true);
    edge.dispose();
    const mini = lumine.workspace.buildTextEditor({ mini: true });
    try {
      lumine.workspace.getElement().appendChild(mini.element);
      assert.equal(lumine.commands.canDispatch(mini.element, "jupyter-watches:add"), false);
    } finally {
      mini.destroy();
    }
  });
  it("runs against the dispatch editor's kernel instead of the active document's kernel", async (t) => {
    const active = kernel();
    const target = kernel();
    const lookup = t.mock.fn(() => target);
    main.consumeJupyterKernel({
      getActiveKernel: () => active,
      getKernelForEditor: lookup,
      peekKernelState: () => ({ language: "python", connectionState: "ready" }),
      onDidChangeKernel: () => new Disposable(),
      onDidRemoveKernel: () => new Disposable(),
    });
    main.consumeJupyterContext({
      getFocusedEditor: (event) =>
        event?.target?.closest("lumine-text-editor")?.getModel() || editor,
      getExpressionAtCursor: () => "chosen",
    });
    editor.setText("chosen");
    editor.selectAll();
    await settle();
    globalThis.attachToDOM(lumine.workspace.getElement());
    editor.element.focus();
    const focused = document.activeElement;
    assert.equal(editor.element.contains(focused), true);
    lumine.commands.dispatch(editor.element, "jupyter-watches:add");
    const pane = main.deserializeWatchesPane();
    const dock = lumine.workspace.getRightDock();
    assert.equal(dock.isContentVisible(), true);
    assert.equal(dock.getActivePaneItem(), pane);
    assert.equal(document.activeElement, focused);
    await settle();
    assert.ok(lookup.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [editor])));
    assert.equal(main.getSession().kernel, target);
    assert.equal(main.getSession().storeFor().watches[0].getCode(), "chosen");
    assert.ok(active.requests.length === 0);
  });
  it("keeps the new context when an older edge for the same service object detaches", async (t) => {
    const target = kernel();
    const lookup = t.mock.fn(() => target);
    main.consumeJupyterKernel({
      getActiveKernel: () => null,
      getKernelForEditor: lookup,
      peekKernelState: () => ({ language: "python", connectionState: "ready" }),
      onDidChangeKernel: () => new Disposable(),
      onDidRemoveKernel: () => new Disposable(),
    });
    const service = { getFocusedEditor: () => editor, getExpressionAtCursor: () => "chosen" };
    const old = main.consumeJupyterContext(service);
    const current = main.consumeJupyterContext(service);
    editor.setText("chosen");
    editor.selectAll();
    await settle();
    old.dispose();
    lumine.commands.dispatch(editor.element, "jupyter-watches:add");
    await settle();
    assert.ok(lookup.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [editor])));
    assert.ok(target.requests.length > 0);
    current.dispose();
  });
});
