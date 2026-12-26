const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Prettier menu command scopes", () => {
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    globalThis.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("prettier");
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("prettier");
  });
  it("requires the handled editor or tree surface for formatting", async (t) => {
    const workspace = lumine.workspace.getElement();
    const editor = await lumine.workspace.open();
    editor.getBuffer().setPath(__filename);
    const main = lumine.packages.getActivePackage("prettier").mainModule;
    const executor = main.consumeCodeFormatExecutor({ formatEditor() {} });
    const selection = main.consumeTreeViewSelection({
      getSelectionSnapshot: () => ({ count: 1, paths: [__filename] }),
    });
    t.mock.method(lumine.project, "getPaths", () => [__dirname]);
    const tree = document.createElement("div");
    tree.className = "tree-view";
    workspace.appendChild(tree);
    try {
      assert.equal(lumine.commands.canDispatch(workspace, "prettier:format"), false);
      assert.equal(lumine.commands.canDispatch(editor.element, "prettier:format"), true);
      editor.setReadOnly(true);
      assert.equal(lumine.commands.canDispatch(editor.element, "prettier:format"), false);
      assert.deepEqual(
        lumine.keymaps.findKeyBindings({ target: editor.element, command: "prettier:format" }),
        [],
      );
      assert.equal(lumine.commands.canDispatch(editor.element, "prettier:format-selected"), false);
      assert.equal(lumine.commands.canDispatch(tree, "prettier:format-selected"), true);
      assert.equal(lumine.commands.canDispatch(workspace, "prettier:format-projects"), true);
    } finally {
      executor.dispose();
      selection.dispose();
      tree.remove();
      editor.destroy();
    }
  });
  it("declines unsaved diagnostics instead of borrowing another global editor", async (t) => {
    const editor = await lumine.workspace.open();
    const unrelated = lumine.workspace.buildTextEditor();
    unrelated.getBuffer().setPath(__filename);
    t.mock.method(lumine.workspace, "getActiveTextEditor", () => unrelated);
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
    try {
      assert.equal(
        lumine.commands.dispatch(lumine.workspace.getElement(), "prettier:show-diagnostics"),
        null,
      );
      assert.equal(warning.mock.callCount(), 0);
    } finally {
      unrelated.destroy();
      editor.destroy();
    }
  });
});
