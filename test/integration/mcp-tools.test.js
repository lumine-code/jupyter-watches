const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { recordRequest, settle, createOutputAccumulator } = require("../helpers/request-fixture");
const path = require("path");
const { Disposable } = require("lumine");
function kernel(t, id) {
  const requests = [];
  return {
    id,
    language: "python",
    displayName: "Python 3",
    destroyed: false,
    executionState: "idle",
    executionCount: 3,
    lastExecutionTime: "2026-10-02T10:00:00.000Z",
    requests,
    request: t.mock.fn(function (specification) {
      return recordRequest(this, specification);
    }),
    onDidBecomeIdle: t.mock.fn(() => new Disposable()),
    generation: 0,
    onDidChangeGeneration: () => ({
      dispose() {},
    }),
  };
}
function provider(kernels) {
  return {
    getActiveKernel: () => kernels[0],
    getRunningKernels: () => kernels,
    onDidChangeKernel: () => new Disposable(),
    onDidRemoveKernel: () => new Disposable(),
  };
}
function outputService() {
  return { createOutputAccumulator };
}

describe("cached watch MCP tools", () => {
  let session;
  let kernels;
  let tools;
  let maxBytes;
  let outputConnection;
  beforeEach((t) => {
    const WatchesSession = require("../../lib/watches-session");
    const { createTools, MAX_RESPONSE_BYTES } = require("../../lib/mcp-tools");
    session = new WatchesSession();
    kernels = [kernel(t, "first"), kernel(t, "second")];
    session.setProvider(provider(kernels));
    outputConnection = session.consumeOutputService(outputService());
    tools = Object.fromEntries(createTools(() => session).map((tool) => [tool.name, tool]));
    maxBytes = MAX_RESPONSE_BYTES;
  });
  afterEach(() => session.destroy());
  function add(source = kernels[1], code = "value") {
    const watch = session.storeFor(source).createWatch();
    watch.setCode(code);
    return watch;
  }
  function evaluate(watch, source, output) {
    if (!watch.isWatching) watch.toggleWatching();
    else watch.run();
    const request = source.requests[source.requests.length - 1];
    if (output) request.receive(output);
    request.receive({
      output_type: "status",
      execution_state: "idle",
    });
  }
  it("requires explicit IDs and does not create stores, evaluate expressions or add idle listeners", async () => {
    assert.throws(
      () => tools.ListJupyterWatches.execute({}),
      (error) => error instanceof Error && /kernelId/.test(error.message),
    );
    assert.equal(
      tools.ListJupyterWatches.execute({
        kernelId: "second",
      }).status,
      "cache-unavailable",
    );
    assert.equal(
      tools.ListJupyterWatches.execute({
        kernelId: "absent",
      }).status,
      "kernel-not-found",
    );
    assert.ok(session.stores.size === 0);
    assert.equal(kernels[1].request.mock.callCount(), 0);
    assert.equal(kernels[1].onDidBecomeIdle.mock.callCount(), 0);
    assert.equal(tools.GetJupyterWatch.annotations.readOnlyHint, true);
  });
  it("gives paused watches stable IDs and does not run their expressions when read", async () => {
    add(kernels[0], "wrong");
    await settle();
    const watch = add(kernels[1], "dangerous_side_effect()");
    const first = tools.ListJupyterWatches.execute({
      kernelId: "second",
    });
    assert.equal(first.watches.length, 1);
    assert.equal(first.watches[0].watchId, watch.id);
    assert.equal(first.watches[0].availability, "no-output");
    assert.equal(first.watches[0].stale, null);
    const result = tools.GetJupyterWatch.execute({
      kernelId: "second",
      watchId: watch.id,
    });
    assert.equal(result.watch.watchId, first.watches[0].watchId);
    assert.equal(result.watch.expression, "dangerous_side_effect()");
    assert.equal(result.watch.isWatching, false);
    assert.equal(kernels[1].request.mock.callCount(), 0);
  });
  it("returns detached plain snapshots, timestamps and bounded output-entry history", async () => {
    const watch = add();
    evaluate(watch, kernels[1], {
      output_type: "execute_result",
      data: {
        "text/plain": "3",
        "image/png": "binary".repeat(100000),
      },
    });
    await settle();
    evaluate(watch, kernels[1], {
      output_type: "stream",
      name: "stdout",
      text: "latest",
    });
    await settle();
    const result = tools.GetJupyterWatch.execute({
      kernelId: "second",
      watchId: watch.id,
      historyLimit: 1,
    });
    assert.match(result.watch.cachedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(result.watch.stale, false);
    assert.equal(result.watch.latest.text, "latest");
    assert.equal(result.history.length, 1);
    assert.equal(result.historyTruncated, true);
    assert.equal(result.historyKind, "output-entries");
    assert.equal(result.historyTimestampsAvailable, false);
    result.history[0].text = "edited";
    result.watch.expression = "different";
    assert.equal(watch.outputStore.outputs[1].text, "latest");
    assert.equal(watch.getCode(), "value");
    const all = tools.GetJupyterWatch.execute({
      kernelId: "second",
      watchId: watch.id,
      historyLimit: 25,
    });
    assert.ok(!JSON.stringify(all).includes("binarybinary"));
    assert.equal(all.history[0].richDataOmitted, true);
  });
  it("previews oversized drafts without materializing them or reading the last accepted code", (t) => {
    const watch = add();
    let source = require("lumine").TextBuffer.createTextSnapshot("x".repeat(65536));
    while (source.length < 1024 * 1024 * 1024)
      source = source.replace(source.length, source.length, source);
    watch.setCode(source);
    const read = t.mock.method(watch, "getCode", () => {
      throw new Error("invalid draft string read");
    });
    const result = tools.GetJupyterWatch.execute({
      kernelId: "second",
      watchId: watch.id,
      maxChars: 64,
    });
    assert.equal(result.watch.expression, "x".repeat(64));
    assert.equal(result.watch.expressionTruncated, true);
    assert.ok(result.watch.inputError.includes("65,536"));
    assert.equal(read.mock.callCount(), 0);
    assert.equal(kernels[1].request.mock.callCount(), 0);
  });
  it("keeps freshness exact when a valid expression exceeds the presentation window", async () => {
    const watch = add(kernels[1], "x".repeat(500));
    evaluate(watch, kernels[1], { output_type: "stream", name: "stdout", text: "ok" });
    await settle();
    const result = tools.GetJupyterWatch.execute({
      kernelId: "second",
      watchId: watch.id,
      maxChars: 64,
    });
    assert.equal(result.watch.expressionTruncated, true);
    assert.equal(result.watch.stale, false);
  });
  it("marks edited, running, changed-kernel and no-new-output snapshots stale", async () => {
    const watch = add();
    evaluate(watch, kernels[1], {
      output_type: "stream",
      name: "stdout",
      text: "3",
    });
    await settle();
    const read = () =>
      tools.GetJupyterWatch.execute({
        kernelId: "second",
        watchId: watch.id,
      }).watch;
    watch.setCode("other");
    await settle();
    assert.equal(read().stale, true);
    assert.equal(read().evaluatedExpression, "value");
    watch.setCode("value");
    await settle();
    watch.run();
    await settle();
    assert.equal(read().stale, true);
    kernels[1].requests[kernels[1].requests.length - 1].receive({
      output_type: "status",
      execution_state: "idle",
    });
    await settle();
    assert.equal(read().stale, true);
    evaluate(watch, kernels[1], {
      output_type: "stream",
      name: "stdout",
      text: "4",
    });
    await settle();
    kernels[1].executionCount++;
    assert.equal(read().stale, true);
  });
  it("bounds the whole response even for escaped text, Unicode and multiple histories", async () => {
    for (let index = 0; index < 30; index++) {
      const watch = add(kernels[1], `value${index}`);
      for (let run = 0; run < 25; run++) {
        evaluate(watch, kernels[1], {
          output_type: "stream",
          name: "stdout",
          text: "\0🦉".repeat(8000),
        });
        await settle();
      }
    }
    const list = tools.ListJupyterWatches.execute({
      kernelId: "second",
      limit: 200,
      maxChars: 8000,
    });
    assert.ok(Buffer.byteLength(JSON.stringify(list), "utf8") <= maxBytes);
    assert.equal(list.responseLimited, true);
    assert.equal(list.nextOffset, list.watches.length);
    const result = tools.GetJupyterWatch.execute({
      kernelId: "second",
      watchId: list.watches[0].watchId,
      historyLimit: 25,
      maxChars: 8000,
    });
    assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") <= maxBytes);
    assert.throws(
      () =>
        tools.GetJupyterWatch.execute({
          kernelId: "second",
          watchId: "w",
          historyLimit: 26,
        }),
      (error) => error instanceof Error && /historyLimit/.test(error.message),
    );
  });
  it("reports missing output providers, removed watches and disconnected kernels", async () => {
    const watch = add();
    session.stores.get(kernels[1]).removeWatchByRef(watch);
    await settle();
    assert.equal(
      tools.GetJupyterWatch.execute({
        kernelId: "second",
        watchId: watch.id,
      }).status,
      "not-found",
    );
    outputConnection.dispose();
    await settle();
    assert.equal(
      tools.ListJupyterWatches.execute({
        kernelId: "second",
      }).status,
      "available",
    );
    session.consumeOutputService(outputService());
    await settle();
    assert.equal(
      tools.ListJupyterWatches.execute({
        kernelId: "second",
      }).status,
      "available",
    );
    session.setProvider(null);
    await settle();
    assert.equal(
      tools.ListJupyterWatches.execute({
        kernelId: "second",
      }).status,
      "provider-unavailable",
    );
  });
});
describe("watch MCP service registration", () => {
  let pkg;
  let consumer;
  let kernelService;
  let outputs;
  const registered = new Map();
  afterEach(async () => {
    if (pkg && lumine.packages.isPackageActive(pkg.name))
      await lumine.packages.deactivatePackage(pkg.name);
    consumer?.dispose();
    kernelService?.dispose();
    outputs?.dispose();
    if (pkg && lumine.packages.isPackageLoaded(pkg.name))
      await lumine.packages.unloadPackage(pkg.name);
    pkg = consumer = kernelService = outputs = null;
    registered.clear();
  });
  it("unregisters and republishes tools while keeping inactive panels passive", async (t) => {
    consumer = lumine.packages.serviceHub.consume("mcp.tools", "^1.0.0", (tools) => {
      const own = tools.filter((tool) =>
        ["ListJupyterWatches", "GetJupyterWatch"].includes(tool.name),
      );
      for (const tool of own) registered.set(tool.name, tool);
      return new Disposable(() => {
        for (const tool of own) registered.delete(tool.name);
      });
    });
    const source = kernel(t, "service-kernel");
    kernelService = lumine.packages.serviceHub.provide(
      "jupyter.kernel",
      "1.0.0",
      provider([source]),
    );
    outputs = lumine.packages.serviceHub.provide("jupyter.output", "1.0.0", outputService());
    pkg = lumine.packages.loadPackage(path.resolve(__dirname, "../.."));
    await lumine.packages.activatePackage(pkg.name);
    await Promise.resolve();
    const main = pkg.mainModule;
    const tool = registered.get("ListJupyterWatches");
    assert.notEqual(tool, undefined);
    assert.equal(
      tool.execute({
        kernelId: source.id,
      }).status,
      "cache-unavailable",
    );
    assert.ok(main.getSession().stores.size === 0);
    assert.equal(source.request.mock.callCount(), 0);
    assert.equal(source.onDidBecomeIdle.mock.callCount(), 0);
    kernelService.dispose();
    await settle();
    assert.equal(
      tool.execute({
        kernelId: source.id,
      }).status,
      "provider-unavailable",
    );
    await lumine.packages.deactivatePackage(pkg.name);
    assert.ok(registered.size === 0);
    assert.equal(
      tool.execute({
        kernelId: source.id,
      }).status,
      "provider-unavailable",
    );
    await lumine.packages.activatePackage(pkg.name);
    assert.equal(registered.size, 2);
  });
});
