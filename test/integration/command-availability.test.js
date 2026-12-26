const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Prettier command availability", () => {
  let main, editor, lease;
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    globalThis.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("prettier")).mainModule;
    editor = await lumine.workspace.open();
  });
  afterEach(async () => {
    lease?.dispose();
    editor.destroy();
    await lumine.packages.deactivatePackage("prettier");
    lease = null;
  });
  it("requires a saved editor and bound executor without executing a formatter", (t) => {
    const formatEditor = t.mock.fn();
    lease = main.consumeCodeFormatExecutor({ formatEditor });
    assert.equal(lumine.commands.canDispatch(editor.element, "prettier:format"), false);
    t.mock.method(editor, "getPath", () => __filename);
    assert.equal(lumine.commands.canDispatch(editor.element, "prettier:format"), true);
    lease.dispose();
    assert.equal(lumine.commands.canDispatch(editor.element, "prettier:format"), false);
    assert.equal(formatEditor.mock.callCount(), 0);
  });
  it("declines project formatting with no roots", (t) => {
    t.mock.method(lumine.project, "getPaths", () => []);
    assert.equal(
      lumine.commands.canDispatch(lumine.workspace.getElement(), "prettier:format-projects"),
      false,
    );
  });
  it("checks cached tree paths without resolving real project paths or scanning the selection", (t) => {
    const path = require("node:path");
    const root = path.join(process.cwd(), "cached-project");
    let selected = [path.join(root, "source.js")];
    t.mock.method(lumine.project, "getPaths", () => [root]);
    const resolve = t.mock.method(lumine.project, "relativizePath", () => {
      throw new Error("Availability must not resolve filesystem identities");
    });
    const scan = t.mock.fn(() => {
      throw new Error("Availability must use the cached snapshot");
    });
    lease = main.consumeTreeViewSelection({
      getSelectionSnapshot: () => ({ paths: selected }),
      selectedPaths: scan,
    });
    const tree = document.createElement("div");
    tree.className = "tree-view";
    assert.equal(lumine.commands.canDispatch(tree, "prettier:format-selected"), true);
    selected = [path.join(process.cwd(), "cached-project-sibling", "outside.js")];
    assert.equal(lumine.commands.canDispatch(tree, "prettier:format-selected"), false);
    selected = [path.join(root, "..legitimate-child", "source.js")];
    assert.equal(lumine.commands.canDispatch(tree, "prettier:format-selected"), true);
    assert.equal(resolve.mock.callCount(), 0);
    assert.equal(scan.mock.callCount(), 0);
  });
});
