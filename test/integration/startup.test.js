const { it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { Disposable } = require("lumine");

it("loads the watch store only for the first live kernel request", async (t) => {
  const root = path.resolve(__dirname, "../..");
  if (lumine.packages.isPackageLoaded("jupyter-watches")) {
    await lumine.packages.unloadPackage("jupyter-watches");
  }
  const load = t.mock.method(require("node:module"), "_load");
  const requests = () =>
    load.mock.calls.filter(({ arguments: args }) => args[0] === "./watches-store").length;
  const first = (await lumine.packages.activatePackage(root)).mainModule.getSession();
  assert.equal(first.storeFor(), null);
  await lumine.packages.unloadPackage("jupyter-watches");
  const dispose = t.mock.fn();
  const kernel = { onDidBecomeIdle: () => new Disposable(dispose) };
  assert.equal(first.storeFor(kernel), null);
  assert.equal(requests(), 0);

  const current = (await lumine.packages.activatePackage(root)).mainModule.getSession();
  current.setKernel(kernel);
  assert.equal(requests(), 0);
  const store = current.storeFor();
  assert.equal(store.kernel, kernel);
  assert.equal(current.storeFor(kernel), store);
  assert.equal(requests(), 1);
  current.forget(kernel);
  assert.equal(dispose.mock.callCount(), 1);
  assert.ok(store.destroyed);
  await lumine.packages.unloadPackage("jupyter-watches");
  assert.equal(dispose.mock.callCount(), 1);
});
