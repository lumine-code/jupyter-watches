const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const etch = require("@lumine-code/etch");
const { WatchStore } = require("../../lib/watch-store");
const Watch = require("../../lib/watch");
const WatchesSession = require("../../lib/watches-session");
const WatchesPane = require("../../lib/watches-pane");
const {
  recordRequest,
  generationKernel,
  settle,
  createOutputAccumulator,
} = require("../helpers/request-fixture");
function kernel() {
  return generationKernel({
    language: "python",
    requests: [],
    request(specification) {
      return recordRequest(this, specification);
    },
    onDidBecomeIdle: () => ({ dispose() {} }),
  });
}
describe("owned watch models", () => {
  it("renders each selected history run with the session generation that produced it", async (t) => {
    const source = kernel();
    const watch = new WatchStore(source, createOutputAccumulator);
    const outputService = {
      normalizeOutput: (output) => output,
      renderDisplay: t.mock.fn((output) => etch.dom("pre", {}, output.data["text/plain"])),
    };
    const component = new Watch({ store: watch, getOutputService: () => outputService });
    const oldOutput = {
      output_type: "display_data",
      data: { "text/plain": "old plot" },
      metadata: {},
    };
    const newOutput = {
      output_type: "display_data",
      data: { "text/plain": "new plot" },
      metadata: {},
    };
    try {
      watch.setCode("plot");
      watch.toggleWatching();
      source.requests[0].receive(oldOutput);
      source.requests[0].finish();
      await settle();
      source.advanceGeneration();
      watch.run();
      source.requests[1].receive(newOutput);
      source.requests[1].finish();
      await settle();

      watch.outputStore.setIndex(0);
      etch.updateSync(component);
      assert.deepEqual(outputService.renderDisplay.mock.calls.at(-1).arguments, [
        oldOutput,
        { kernel: source, kernelGeneration: 0 },
      ]);
      assert.ok(component.element.textContent.includes("old plot"));
      assert.equal(source.generation, 1);

      watch.outputStore.setIndex(1);
      etch.updateSync(component);
      assert.deepEqual(outputService.renderDisplay.mock.calls.at(-1).arguments, [
        newOutput,
        { kernel: source, kernelGeneration: 1 },
      ]);
      assert.ok(component.element.textContent.includes("new plot"));
      assert.deepEqual(watch.outputStore.history, [[oldOutput], [newOutput]]);
      assert.deepEqual(watch.outputStore.outputs, [oldOutput, newOutput]);
    } finally {
      component.destroy();
      watch.destroy();
    }
  });

  it("keeps unattributed history detached across renderer replacement and a new generation", async (t) => {
    const source = kernel();
    const watch = new WatchStore(source);
    const renderer = () => ({
      normalizeOutput: (output) => output,
      renderDisplay: t.mock.fn((output) => etch.dom("pre", {}, output.text)),
    });
    const original = renderer();
    const storedOutput = { output_type: "stream", name: "stdout", text: "stored" };
    const newOutput = { output_type: "stream", name: "stdout", text: "new" };
    watch.outputStore.appendOutput(storedOutput);
    const component = new Watch({ store: watch, getOutputService: () => original });
    try {
      assert.deepEqual(original.renderDisplay.mock.calls.at(-1).arguments[1], {
        kernel: source,
        kernelGeneration: null,
      });
      source.advanceGeneration();
      watch.outputStore.setAccumulatorFactory(createOutputAccumulator);
      const replacement = renderer();
      await component.update({ getOutputService: () => replacement });
      assert.deepEqual(replacement.renderDisplay.mock.calls.at(-1).arguments[1], {
        kernel: source,
        kernelGeneration: null,
      });

      watch.setCode("value");
      watch.toggleWatching();
      source.requests[0].receive(newOutput);
      source.requests[0].finish();
      await settle();
      etch.updateSync(component);
      assert.deepEqual(replacement.renderDisplay.mock.calls.at(-1).arguments[1], {
        kernel: source,
        kernelGeneration: 1,
      });
      watch.outputStore.setIndex(0);
      etch.updateSync(component);
      assert.equal(replacement.renderDisplay.mock.calls.at(-1).arguments[1].kernelGeneration, null);
      assert.deepEqual(watch.outputStore.history, [[storedOutput], [newOutput]]);
    } finally {
      component.destroy();
      watch.destroy();
    }
  });

  it("keeps its expression and history while cancelling an older session generation", async () => {
    const source = kernel();
    const watch = new WatchStore(source);
    watch.setCode("value");
    watch.toggleWatching();
    source.requests[0].receive({ output_type: "stream", name: "stdout", text: "retained" });
    source.advanceGeneration();
    await settle();
    assert.equal(source.requests[0].disposed, true);
    assert.equal(watch.getCode(), "value");
    assert.equal(watch.outputStore.outputs[0].text, "retained");
    assert.equal(watch.isWatching, true);
    assert.equal(watch._running, false);
    watch.run();
    assert.equal(source.requests[1].generation, 1);
    watch.destroy();
  });
  it("recreates view editors without recreating the watch definition or its outputs", async () => {
    const session = new WatchesSession();
    session.setKernel(kernel());
    const watch = session.storeFor().createWatch();
    watch.setCode("value");
    watch.outputStore.appendOutput({ output_type: "stream", name: "stdout", text: "retained" });
    const original = new WatchesPane(session);
    etch.updateSync(original.component);
    const firstEditor = [...session.storeFor().editors.keys()][0];
    assert.equal(firstEditor.getText(), "value");
    original.destroy();
    await settle();
    assert.equal(firstEditor.isDestroyed(), true);
    assert.notEqual(watch.destroyed, true);
    const replacement = new WatchesPane(session);
    etch.updateSync(replacement.component);
    const secondEditor = [...session.storeFor().editors.keys()][0];
    assert.notEqual(secondEditor, firstEditor);
    assert.equal(secondEditor.getText(), "value");
    assert.ok(replacement.element.textContent.includes("retained"));
    replacement.destroy();
    session.destroy();
  });
  it("incrementally bounds thousands of chunks and preserves cursor, clear and display state across renderer replacement", async (t) => {
    const source = kernel();
    const session = new WatchesSession();
    session.setKernel(source);
    const factory = () => t.mock.fn(createOutputAccumulator);
    const first = { createOutputAccumulator: factory() };
    let outputConnection = session.consumeOutputService(first);
    const watch = session.storeFor().createWatch();
    watch.setCode("value");
    watch.toggleWatching();
    const request = source.requests[0];
    assert.equal(request.specification.collectOutputs, false);
    for (let index = 0; index < 5000; index++)
      request.receive({ output_type: "stream", name: "stdout", text: "x" });
    assert.equal(watch.outputStore.outputs.length, 1);
    assert.equal(watch.outputStore.outputs[0].text.length, 5000);
    request.receive({ output_type: "stream", name: "stdout", text: "\r" });
    outputConnection.dispose();
    const replacement = { createOutputAccumulator: factory() };
    outputConnection = session.consumeOutputService(replacement);
    request.receive({ output_type: "stream", name: "stdout", text: "Y" });
    assert.equal(watch.outputStore.outputs[0].text, "Y" + "x".repeat(4999));
    assert.equal(first.createOutputAccumulator.mock.callCount(), 1);
    assert.equal(replacement.createOutputAccumulator.mock.callCount(), 0);
    request.receive({
      output_type: "display_data",
      transient: { display_id: "value" },
      data: { "text/plain": "original" },
      metadata: {},
    });
    request.receive({ output_type: "clear_output", wait: true });
    outputConnection.dispose();
    outputConnection = session.consumeOutputService({ createOutputAccumulator: factory() });
    request.receive({
      output_type: "update_display_data",
      transient: { display_id: "value" },
      data: { "text/plain": "updated" },
      metadata: {},
    });
    assert.equal(watch.outputStore.outputs.length, 2);
    assert.equal(watch.outputStore.outputs[1].data["text/plain"], "updated");
    request.receive({ output_type: "stream", name: "stdout", text: "after" });
    assert.equal(watch.outputStore.outputs.length, 1);
    assert.equal(watch.outputStore.outputs[0].text, "after");
    request.finish();
    await settle();
    outputConnection.dispose();
    watch.run();
    source.requests[1].receive({ output_type: "stream", name: "stdout", text: "new run" });
    assert.equal(watch.outputStore.history[0][0].text, "after");
    assert.equal(watch.outputStore.history[1][0].text, "new run");
    session.destroy();
  });

  it("converts pre-factory records once when the first renderer arrives", () => {
    const session = new WatchesSession();
    session.setKernel(kernel());
    const watch = session.storeFor().createWatch();
    watch.outputStore.appendOutput({ output_type: "stream", name: "stdout", text: "ab" });
    watch.outputStore.appendOutput({ output_type: "stream", name: "stdout", text: "cd\r" });
    const outputConnection = session.consumeOutputService({ createOutputAccumulator });
    outputConnection.dispose();
    watch.outputStore.appendOutput({ output_type: "stream", name: "stdout", text: "X" });
    assert.equal(watch.outputStore.outputs.length, 1);
    assert.equal(watch.outputStore.outputs[0].text, "Xbcd");
    session.destroy();
  });

  it("retains partial output and exposes terminal failure without collecting a second result buffer", async () => {
    const source = kernel();
    const watch = new WatchStore(source, createOutputAccumulator);
    watch.setCode("value");
    watch.toggleWatching();
    const request = source.requests[0];
    request.receive({ output_type: "stream", name: "stdout", text: "partial" });
    request.finish({ status: "timeout" });
    await settle();
    assert.equal(watch.outputStore.outputs[0].text, "partial");
    assert.equal(watch.outputStore.outputs[1].output_type, "error");
    assert.ok(watch.outputStore.outputs[1].evalue.includes("timeout"));
    assert.equal(watch._running, false);
    assert.deepEqual((await request.done).outputs, []);
    watch.destroy();
  });
});
