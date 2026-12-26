const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Prettier service lifecycle", () => {
  let main;
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    main = (await lumine.packages.activatePackage("prettier")).mainModule;
  });
  it("removes the linter delegate with its service edge", (t) => {
    const linterInterface = require("../../lib/linter-interface");
    const linter = { dispose: t.mock.fn(), setMessages() {} };
    const registration = main.consumeLinterRegistry(() => linter);
    assert.equal(linterInterface.get(), linter);
    registration.dispose();
    assert.ok(linter.dispose.mock.callCount() > 0);
    assert.equal(linterInterface.get(), null);
  });
  it("clears diagnostics when their editor moves or closes", async (t) => {
    const editor = await lumine.workspace.open();
    editor.getBuffer().setPath(__filename);
    const linter = { dispose() {}, setMessages: t.mock.fn() };
    const edge = main.consumeLinterRegistry(() => linter);
    const changedPath = __filename + ".renamed";
    editor.getBuffer().setPath(changedPath);
    globalThis.assertCalledWith(linter.setMessages, __filename, []);
    editor.destroy();
    globalThis.assertCalledWith(linter.setMessages, changedPath, []);
    edge.dispose();
  });

  it("clears shared diagnostics once per path or grammar change and only on the last close", async (t) => {
    const editor = await lumine.workspace.open();
    const buffer = editor.getBuffer();
    buffer.setPath(__filename);
    const split = editor.copy();
    lumine.workspace.getActivePane().splitRight({ items: [split] });
    const linter = { dispose() {}, setMessages: t.mock.fn() };
    const edge = main.consumeLinterRegistry(() => linter);
    try {
      const grammar = editor.getGrammar();
      editor.setGrammar(lumine.grammars.nullGrammar);
      assert.deepEqual(globalThis.callArgs(linter.setMessages), [[__filename, []]]);
      editor.setGrammar(grammar);
      linter.setMessages.mock.resetCalls();

      const renamed = __filename + ".renamed";
      buffer.setPath(renamed);
      assert.deepEqual(globalThis.callArgs(linter.setMessages), [[__filename, []]]);
      linter.setMessages.mock.resetCalls();
      editor.destroy();
      assert.equal(linter.setMessages.mock.callCount(), 0);
      split.destroy();
      assert.deepEqual(globalThis.callArgs(linter.setMessages), [[renamed, []]]);
    } finally {
      edge.dispose();
      if (!editor.isDestroyed()) editor.destroy();
      if (!split.isDestroyed()) split.destroy();
    }
  });

  it("removes the executor edge without discarding a newer registration", async (t) => {
    const first = main.consumeCodeFormatExecutor({ formatEditor: () => Promise.resolve(true) });
    const secondService = { formatEditor: t.mock.fn(async () => true) };
    const second = main.consumeCodeFormatExecutor(secondService);
    first.dispose();
    const editor = await lumine.workspace.open();
    editor.getBuffer().setPath(__filename);
    const target = editor.element;
    lumine.commands.dispatch(target, "prettier:format");
    await Promise.resolve();
    globalThis.assertCalledWith(secondService.formatEditor, editor, {
      provider: "prettier",
      reason: "manual",
    });
    second.dispose();
    assert.equal(lumine.commands.dispatch(target, "prettier:format"), null);
    assert.equal(secondService.formatEditor.mock.callCount(), 1);
    editor.destroy();
  });
});
