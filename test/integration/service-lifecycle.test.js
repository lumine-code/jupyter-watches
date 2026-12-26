const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { createOutputAccumulator } = require("../helpers/request-fixture");
const { Disposable } = require("lumine");

describe("watches service replacement", () => {
  let main;
  beforeEach(() => {
    main = require("../../lib/main");
    main.initialize();
    main.activate();
  });
  afterEach(() => main.deactivate());

  function provider() {
    return {
      getActiveKernel: () => null,
      onDidChangeKernel: () => new Disposable(),
      onDidRemoveKernel: () => new Disposable(),
    };
  }

  it("keeps the newer kernel provider when the old one detaches", async () => {
    const pane = main.deserializeWatchesPane();
    const original = main.consumeJupyterKernel(provider());
    const next = provider();
    const replacement = main.consumeJupyterKernel(next);
    await Promise.resolve();
    original.dispose();
    assert.notEqual(pane.destroyed, true);
    assert.equal(main.getSession().provider, next);
    replacement.dispose();
    assert.notEqual(pane.destroyed, true);
    assert.equal(main.getSession().provider, null);
  });

  it("keeps the newer output service when the old one detaches", () => {
    const pane = main.deserializeWatchesPane();
    const original = main.consumeJupyterOutput({ createOutputAccumulator });
    const next = { createOutputAccumulator };
    const replacement = main.consumeJupyterOutput(next);
    original.dispose();
    assert.notEqual(pane.destroyed, true);
    assert.equal(main.getSession().outputService, next);
    replacement.dispose();
    assert.notEqual(pane.destroyed, true);
    assert.equal(main.getSession().outputService, null);
  });
});
