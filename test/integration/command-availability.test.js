const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
describe("watch command availability", () => {
  it("limits removal to owned watch input editors", () => {
    const main = require("../../lib/main");
    main.initialize();
    main.activate();
    const editor = lumine.workspace.buildTextEditor();
    const target = editor.getElement();
    try {
      assert.equal(lumine.commands.canDispatch(target, "jupyter-watches:remove"), false);
      target.classList.add("watch-input");
      assert.equal(lumine.commands.canDispatch(target, "jupyter-watches:remove"), true);
    } finally {
      editor.destroy();
      main.deactivate();
    }
  });
});
