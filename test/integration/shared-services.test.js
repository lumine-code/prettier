const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Disposable, Task } = require("lumine");

describe("Prettier shared service ownership", () => {
  let main, directory, file, treeMain, tree, busyMain, linterMain, formatter, providers, tasks;
  function provide(name, payload) {
    const lease = lumine.packages.serviceHub.provide(name, "1.0.0", payload);
    providers.push(lease);
    return lease;
  }
  function dispatchSelected() {
    return lumine.commands.dispatch(tree.element, "prettier:format-selected");
  }
  beforeEach(async (t) => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    globalThis.attachToDOM(lumine.workspace.getElement());
    directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "prettier-service-")));
    file = path.join(directory, "selected.js");
    fs.writeFileSync(file, "const sample=1;");
    lumine.project.setPaths([directory]);
    lumine.config.set("prettier.useGlobalPrettier", false);
    providers = [];
    tasks = [];
    // Replace the outer file-writing Task before any activation or command.
    t.mock.method(Task, "once", (_worker, projects) => {
      tasks.push(projects);
      return { childProcess: { once() {} }, on: () => new Disposable(), terminate() {} };
    });
    treeMain = (await lumine.packages.activatePackage("tree-view")).mainModule;
    tree = treeMain.getTreeViewInstance();
    await tree.revealPath(file, { show: true });
    busyMain = (await lumine.packages.activatePackage("busy-signal")).mainModule;
    linterMain = (await lumine.packages.activatePackage("linter")).mainModule;
    formatter = (await lumine.packages.activatePackage("code-format")).mainModule;
    main = (await lumine.packages.activatePackage("prettier")).mainModule;
  });
  afterEach(async () => {
    for (const provider of providers) provider.dispose();
    await lumine.packages.deactivatePackage("prettier");
    lumine.project.setPaths([]);
    tree.updateRoots();
    await lumine.fileWatchClient.settlePendingTeardown();
    const relative = path.relative(fs.realpathSync.native(os.tmpdir()), directory);
    if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) {
      throw new Error("Unsafe service fixture cleanup");
    }
    assert.equal(fs.readFileSync(file, "utf8"), "const sample=1;");
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("keeps real tree selection after one of two shared payload edges retires", async () => {
    const api = treeMain.provideTreeViewSelection();
    const first = provide("tree-view.selection", api);
    provide("tree-view.selection", api);
    first.dispose();
    await dispatchSelected();
    assert.equal(tasks.length, 1);
    assert.deepEqual(tasks[0]?.[0].files, [file]);
  });

  it("restores the older live tree selector when the newest edge retires", async () => {
    provide("tree-view.selection", treeMain.provideTreeViewSelection());
    const newer = provide("tree-view.selection", { selectedPaths: () => [] });
    newer.dispose();
    await dispatchSelected();
    assert.equal(tasks.length, 1);
  });

  it("does not start a stale format when the same selector is withdrawn and published again", async (t) => {
    const api = {
      getSelectionSnapshot: () => ({ paths: [file] }),
      selectedPaths: t.mock.fn(() => {
        original.dispose();
        provide("tree-view.selection", api);
        return [file];
      }),
    };
    const original = provide("tree-view.selection", api);
    await dispatchSelected();
    assert.equal(api.selectedPaths.mock.callCount(), 1);
    assert.equal(tasks.length, 0);

    api.selectedPaths.mock.mockImplementation(() => [file]);
    await dispatchSelected();
    assert.equal(tasks.length, 1);
    assert.deepEqual(tasks[0][0].files, [file]);
  });

  for (const stage of ["create", "add"]) {
    it(`releases progress withdrawn in ${stage} without losing the format task`, async (t) => {
      const handle = {
        dispose: t.mock.fn(),
        add: t.mock.fn(() => registration.dispose()),
      };
      const registration = provide("busy-signal", {
        create() {
          if (stage === "create") registration.dispose();
          return handle;
        },
      });
      await dispatchSelected();
      assert.equal(tasks.length, 1);
      assert.equal(handle.add.mock.callCount(), stage === "create" ? 0 : 1);
      assert.equal(handle.dispose.mock.callCount(), 1);
    });
  }

  it("keeps the real busy registry available after a shared payload edge retires", async () => {
    const api = busyMain.provideBusySignal();
    const first = provide("busy-signal", api);
    provide("busy-signal", api);
    first.dispose();
    await dispatchSelected();
    assert.equal(tasks.length, 1);
    assert.equal(
      busyMain.instance.registry
        .getTilesActive()
        .some((entry) => entry.title.includes("prettier: Formatting")),
      true,
    );
  });

  it("restores the older real executor when its replacement edge retires", async (t) => {
    const editor = await lumine.workspace.open();
    editor.getBuffer().setPath(file);
    const older = formatter.provideCodeFormatExecutor();
    const newer = formatter.provideCodeFormatExecutor();
    // The actual frozen service objects are used; mock their common outer edit boundary.
    t.mock.method(formatter.manager, "formatEditor", async () => true);
    provide("code-format.executor", older);
    const latest = provide("code-format.executor", newer);
    latest.dispose();
    await lumine.commands.dispatch(editor.element, "prettier:format");
    globalThis.assertCalledWith(formatter.manager.formatEditor, editor, {
      provider: "prettier",
      reason: "manual",
    });
    editor.destroy();
  });

  it("retains real indie diagnostics when the same registry payload is consumed twice", () => {
    const api = linterMain.provideLinterRegistry();
    provide("linter.registry", api);
    const linterInterface = require(
      path.join(lumine.packages.getActivePackage("prettier").path, "lib/linter-interface"),
    );
    const delegate = linterInterface.get();
    linterInterface.report(
      { message: "Fixture error", loc: { line: 1, column: 1 } },
      { path: file },
    );
    assert.equal(delegate.getMessages().length, 1);
    provide("linter.registry", api);
    assert.equal(linterInterface.get(), delegate);
    assert.equal(linterInterface.get().getMessages().length, 1);
  });

  it("restores the most recent surviving selection edge in A-B-A order", async () => {
    const a = treeMain.provideTreeViewSelection();
    provide("tree-view.selection", a);
    const b = provide("tree-view.selection", { selectedPaths: () => [] });
    const latest = provide("tree-view.selection", a);
    latest.dispose();
    await dispatchSelected();
    assert.equal(tasks.length, 0);
    b.dispose();
    await dispatchSelected();
    assert.equal(tasks.length, 1);
  });

  it("does not publish a staged old indie delegate over a reentrant replacement activation", (t) => {
    const api = linterMain.provideLinterRegistry();
    const linterInterface = require(
      path.join(lumine.packages.getActivePackage("prettier").path, "lib/linter-interface"),
    );
    const retiredDestroyed = t.mock.fn();
    const replacementDestroyed = t.mock.fn();
    let replacement, lease;
    provide("linter.registry", (options) => {
      const retired = api(options);
      retired.onDidDestroy(retiredDestroyed);
      // Exercise opaque factory cleanup/reentry through the actual bootstrap and Indie factory.
      main.deactivate();
      main.activate();
      lease = main.consumeLinterRegistry(api);
      replacement = linterInterface.get();
      replacement.onDidDestroy(replacementDestroyed);
      return retired;
    });
    try {
      assert.equal(linterInterface.get(), replacement);
      assert.equal(retiredDestroyed.mock.callCount(), 1);
      assert.equal(replacementDestroyed.mock.callCount(), 0);
      linterInterface.report(
        { message: "Current diagnostic", loc: { line: 1, column: 1 } },
        { path: file },
      );
      assert.equal(replacement.getMessages().length, 1);
    } finally {
      lease.dispose();
    }
    assert.equal(replacementDestroyed.mock.callCount(), 1);
  });
});
