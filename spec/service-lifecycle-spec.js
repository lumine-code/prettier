describe("Prettier service lifecycle", () => {
  let main;
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    main = (await lumine.packages.activatePackage("prettier")).mainModule;
  });
  it("removes the linter delegate with its service edge", () => {
    const linterInterface = require("../lib/linter-interface");
    const linter = { dispose: jasmine.createSpy("dispose"), setMessages() {} };
    const registration = main.consumeLinterRegistry(() => linter);
    expect(linterInterface.get()).toBe(linter);
    registration.dispose();
    expect(linter.dispose).toHaveBeenCalled();
    expect(linterInterface.get()).toBeNull();
  });
  it("clears diagnostics when their editor moves or closes", async () => {
    const editor = await lumine.workspace.open();
    editor.getBuffer().setPath(__filename);
    const linter = { dispose() {}, setMessages: jasmine.createSpy("messages") };
    const edge = main.consumeLinterRegistry(() => linter);
    const changedPath = __filename + ".renamed";
    editor.getBuffer().setPath(changedPath);
    expect(linter.setMessages).toHaveBeenCalledWith(__filename, []);
    editor.destroy();
    expect(linter.setMessages).toHaveBeenCalledWith(changedPath, []);
    edge.dispose();
  });

  it("clears shared diagnostics once per path or grammar change and only on the last close", async () => {
    const editor = await lumine.workspace.open();
    const buffer = editor.getBuffer();
    buffer.setPath(__filename);
    const split = editor.copy();
    lumine.workspace.getActivePane().splitRight({ items: [split] });
    const linter = { dispose() {}, setMessages: jasmine.createSpy("messages") };
    const edge = main.consumeLinterRegistry(() => linter);
    try {
      const grammar = editor.getGrammar();
      editor.setGrammar(lumine.grammars.nullGrammar);
      expect(linter.setMessages).toHaveBeenCalledOnceWith(__filename, []);
      editor.setGrammar(grammar);
      linter.setMessages.calls.reset();

      const renamed = __filename + ".renamed";
      buffer.setPath(renamed);
      expect(linter.setMessages).toHaveBeenCalledOnceWith(__filename, []);
      linter.setMessages.calls.reset();
      editor.destroy();
      expect(linter.setMessages).not.toHaveBeenCalled();
      split.destroy();
      expect(linter.setMessages).toHaveBeenCalledOnceWith(renamed, []);
    } finally {
      edge.dispose();
      if (!editor.isDestroyed()) editor.destroy();
      if (!split.isDestroyed()) split.destroy();
    }
  });

  it("removes the executor edge without discarding a newer registration", async () => {
    const first = main.consumeCodeFormatExecutor({ formatEditor: () => Promise.resolve(true) });
    const secondService = { formatEditor: jasmine.createSpy("formatEditor").and.resolveTo(true) };
    const second = main.consumeCodeFormatExecutor(secondService);
    first.dispose();
    const editor = await lumine.workspace.open();
    editor.getBuffer().setPath(__filename);
    const target = editor.element;
    lumine.commands.dispatch(target, "prettier:format");
    await Promise.resolve();
    expect(secondService.formatEditor).toHaveBeenCalledWith(editor, {
      provider: "prettier",
      reason: "manual",
    });
    second.dispose();
    expect(lumine.commands.dispatch(target, "prettier:format")).toBeNull();
    expect(secondService.formatEditor.calls.count()).toBe(1);
    editor.destroy();
  });
});
