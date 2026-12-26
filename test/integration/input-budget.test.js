const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { TextBuffer } = require("lumine");
const etch = require("@lumine-code/etch");
function hugeSource() {
  let source = TextBuffer.createTextSnapshot("x".repeat(65536));
  while (source.length < 1024 * 1024 * 1024)
    source = source.replace(source.length, source.length, source);
  return source;
}
const Watch = require("../../lib/watch");
const { WatchStore } = require("../../lib/watch-store");
const WatchesStore = require("../../lib/watches-store");
const { recordRequest } = require("../helpers/request-fixture");
function kernel() {
  return {
    generation: 0,
    executed: [],
    requests: [],
    onDidChangeGeneration: () => ({ dispose() {} }),
    onDidBecomeIdle: () => ({ dispose() {} }),
    request(spec) {
      return recordRequest(this, spec);
    },
  };
}
describe("watch expression input budget", () => {
  let owner, store, view;
  beforeEach(() => {
    owner = kernel();
    store = new WatchStore(owner);
    view = new Watch({ store });
  });
  afterEach(() => {
    view?.destroy();
    store.destroy();
  });
  it("cancels pending work, retains a huge draft after remount, and blocks stale automatic runs", (t) => {
    view.editor.setText("old");
    view.handleRun();
    const request = owner.requests[0];
    const editor = view.editor;
    const read = t.mock.method(editor, "getText", () => {
      throw new Error("whole input read");
    });
    editor.setText(hugeSource());
    etch.updateSync(view);
    view.handleRun();
    view.blur();
    store.run();
    assert.equal(request.disposed, true);
    assert.equal(owner.requests.length, 1);
    assert.ok(store.codeError.includes("65,536"));
    assert.equal(read.mock.callCount(), 0);
    read.mock.restore();
    view.destroy();
    view = new Watch({ store });
    assert.equal(view.editor.getBuffer().getLength(), 1024 * 1024 * 1024);
    view.editor.setText("new");
    view.handleRun();
    assert.equal(owner.requests.length, 2);
    assert.equal(owner.requests[1].code, "new");
    assert.equal(store.codeError, null);
  });
  it("imports a complete giant selection as an invalid draft without a string read or execution", (t) => {
    const editor = lumine.workspace.buildTextEditor({ autoHeight: false });
    const watches = new WatchesStore(owner);
    try {
      editor.setText(hugeSource());
      editor.selectAll();
      const read = t.mock.method(editor, "getSelectedText", () => {
        throw new Error("selection flatten");
      });
      watches.addWatchFromEditor(editor);
      assert.equal(read.mock.callCount(), 0);
      assert.equal(watches.watches[0].codeSource.length, 1024 * 1024 * 1024);
      assert.ok(owner.requests.length === 0);
      read.mock.restore();
    } finally {
      editor.destroy();
      watches.destroy();
    }
  });
  it("accepts a complete boundary expression and exposes invalid legacy reads explicitly", () => {
    assert.equal(store.setCode("a".repeat(65536)), true);
    assert.equal(store.getCode().length, 65536);
    assert.equal(store.setCode("b".repeat(65537)), false);
    assert.throws(
      () => store.getCode(),
      (error) => error instanceof RangeError && /65,536/.test(error.message),
    );
  });
});
