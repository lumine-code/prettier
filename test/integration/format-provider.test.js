const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("path");
const { TextBuffer } = require("lumine");

describe("Prettier formatting provider", () => {
  let editor,
    engine,
    provider,
    resolveEngine,
    createFormatProvider,
    onError,
    onSuccess,
    projectPaths;
  const fixturePath = path.join(__dirname, "../../spec", "fixtures", "project", "messy.js");

  const deferred = () => {
    let resolve, reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    return { promise, resolve, reject };
  };

  const snapshot = (options = {}) => {
    const text = editor.getText();
    const buffer = editor.getBuffer();
    const revision = buffer.getTextRevision();
    const filePath = editor.getPath();
    return Object.freeze({
      text,
      path: filePath,
      reason: "command",
      signal: new AbortController().signal,
      isCurrent: () => buffer.getTextRevision() === revision && editor.getPath() === filePath,
      ...options,
    });
  };

  const applyToCopy = (text, edits) => {
    const buffer = new TextBuffer({ text });
    try {
      for (const edit of [...edits].sort((a, b) => b.oldRange.compare(a.oldRange)))
        buffer.setTextInRange(edit.oldRange, edit.newText);
      return buffer.getText();
    } finally {
      buffer.destroy();
    }
  };

  beforeEach(async (t) => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    projectPaths = lumine.project.getPaths();
    // This fixture is its own project. The package's .prettierignore excludes
    // spec/fixtures, which must not become this project's ignore policy merely
    // because another suite ran with a different set of project directories.
    lumine.project.setPaths([path.dirname(fixturePath)]);
    await lumine.packages.activatePackage(path.resolve(__dirname, "../.."));
    // Use this package generation, including its worker after lifecycle tests.
    ({ createFormatProvider } = require("../../lib/format-provider"));
    editor = await lumine.workspace.open(fixturePath);
    lumine.config.set("prettier.requireProjectDependency", false);
    lumine.config.set("prettier.requireConfig", false);
    lumine.config.set("prettier.respectEslintignore", false);
    lumine.config.set("prettier.ignoreNodeModules", true);
    engine = {
      getFileInfo: t.mock.fn(async () => ({ inferredParser: "babel", ignored: false })),
      resolveConfig: t.mock.fn(async () => ({})),
      format: t.mock.fn(async (text) => text),
    };
    resolveEngine = t.mock.fn(() => engine);
    onError = t.mock.fn();
    onSuccess = t.mock.fn();
    provider = createFormatProvider({ getPrettierInstance: resolveEngine, onError, onSuccess });
  });

  afterEach(() => {
    editor.destroy();
    require("../../lib/prettier-service").terminate();
    lumine.project.setPaths(projectPaths);
  });

  it("rejects an oversized immutable source before invoking its lazy text getter", async () => {
    const request = snapshot({ textSource: { length: 600000000 } });
    const guarded = {
      ...request,
      get text() {
        throw new Error("source materialized");
      },
    };
    await assert.rejects(
      provider.formatEntireFile(editor, guarded),
      (error) => error instanceof Error && /budget/.test(error.message),
    );
    assert.equal(resolveEngine.mock.callCount(), 0);
    assert.equal(onError.mock.callCount(), 1);
  });

  it("rejects an oversized engine result before preparing or applying an edit", async (t) => {
    const oversizedResult = "x".repeat(16 * 1024 * 1024 + 1);
    engine.format.mock.mockImplementation(async () => oversizedResult);
    const before = editor.getText();
    t.mock.method(editor.getBuffer(), "getChangesToText", () => {
      throw new Error("oversized result diffed");
    });
    await assert.rejects(
      provider.formatEntireFile(editor, snapshot()),
      (error) => error instanceof Error && /budget/.test(error.message),
    );
    assert.equal(editor.getText(), before);
    assert.equal(editor.getBuffer().getChangesToText.mock.callCount(), 0);
  });

  it("returns a guarded file plan without changing text, selections or undo history", async (t) => {
    const source = "const  foo={a:1}\nmodule.exports=foo\n";
    const target = "const foo = { a: 1 };\nmodule.exports = foo;\n";
    editor.setText(source);
    editor.setSelectedBufferRanges([
      [
        [0, 7],
        [0, 10],
      ],
      [
        [1, 0],
        [1, 6],
      ],
    ]);
    editor.getBuffer().clearUndoStack();
    const selections = editor.getSelectedBufferRanges().map((range) => range.copy());
    const write = t.mock.method(editor, "setText");
    const writeDiff = t.mock.method(editor.getBuffer(), "setTextViaDiff");
    const moveCursor = t.mock.method(editor, "setCursorBufferPosition");
    engine.format.mock.mockImplementation(async () => target);
    const request = snapshot();

    const result = await provider.formatEntireFile(editor, request);

    assert.equal(result.text, target);
    assert.equal(applyToCopy(source, result.edits), target);
    assert.equal(result.isCurrent(), true);
    assert.ok(onSuccess.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [request])));
    assert.equal(editor.getText(), source);
    assert.deepEqual(editor.getSelectedBufferRanges(), selections);
    assert.equal(write.mock.callCount(), 0);
    assert.equal(writeDiff.mock.callCount(), 0);
    assert.equal(moveCursor.mock.callCount(), 0);
    editor.undo();
    assert.equal(editor.getText(), source);
  });

  it("shares eligibility and config work across canFormat and the formatting request", async () => {
    const request = snapshot();
    assert.equal(await provider.canFormat(editor, request), true);
    assert.deepEqual(await provider.formatEntireFile(editor, request), []);
    assert.ok(onSuccess.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [request])));
    assert.equal(engine.getFileInfo.mock.callCount(), 1);
    assert.equal(engine.resolveConfig.mock.callCount(), 1);
    assert.equal(engine.getFileInfo.mock.calls.at(-1).arguments[2], request.signal);
    assert.equal(engine.resolveConfig.mock.calls.at(-1).arguments[1], request.signal);
    assert.equal(engine.format.mock.calls.at(-1).arguments[2], request.signal);
    assert.equal(engine.getFileInfo.mock.calls.at(-1).arguments[1].withNodeModules, false);
    assert.equal(resolveEngine.mock.calls.at(-1).arguments[0], request.path);
  });

  it("uses the supplied snapshot and revision guard without rereading the editor text", async (t) => {
    const input = snapshot();
    const readSource = t.mock.fn(() => input.text);
    const request = {
      ...input,
      get text() {
        return readSource();
      },
    };
    const readText = t.mock.method(editor, "getText");
    assert.equal(await provider.canFormat(editor, request), true);
    assert.deepEqual(await provider.formatEntireFile(editor, request), []);
    assert.equal(engine.format.mock.calls.at(-1).arguments[0], input.text);
    assert.equal(readSource.mock.callCount(), 1);
    assert.equal(readText.mock.callCount(), 0);
  });

  it("does not reuse eligibility after a rename back to the original path", async () => {
    const request = snapshot();
    assert.equal(await provider.canFormat(editor, request), true);
    const buffer = editor.getBuffer();
    buffer.setPath(path.join(path.dirname(fixturePath), "temporary.js"));
    buffer.setPath(fixturePath);
    assert.equal(request.isCurrent(), true);
    assert.equal(await provider.formatEntireFile(editor, request), null);
    assert.equal(engine.format.mock.callCount(), 0);
    assert.equal(onSuccess.mock.callCount(), 0);
  });

  it("does not share one editor's cached eligibility with another split", async () => {
    const request = snapshot();
    const split = editor.copy();
    try {
      assert.equal(await provider.canFormat(editor, request), true);
      assert.equal(await provider.formatEntireFile(split, request), null);
      assert.equal(engine.format.mock.callCount(), 0);
      assert.deepEqual(await provider.formatEntireFile(editor, request), []);
      assert.equal(engine.getFileInfo.mock.callCount(), 1);
    } finally {
      split.destroy();
    }
  });

  it("does not materialize a request cancelled after eligibility is cached", async () => {
    const controller = new AbortController();
    const request = {
      ...snapshot({ signal: controller.signal }),
      get text() {
        throw new Error("cancelled source read");
      },
    };
    assert.equal(await provider.canFormat(editor, request), true);
    const pending = provider.formatEntireFile(editor, request);
    controller.abort();
    assert.equal(await pending, null);
    assert.equal(engine.format.mock.callCount(), 0);
  });

  it("formats unchanged selections once each through the hub without remapping or diffing", async (t) => {
    const hub = (await lumine.packages.activatePackage("code-format")).mainModule;
    t.mock.method(require("../../lib/format-provider"), "createFormatProvider", () => provider);
    const source = "const a = 1;\r\nconst b = 2;\r\nconst c = 3;\r\n";
    editor.setText(source);
    const ranges = [0, 1, 2].map((row) => [
      [row, 0],
      [row, 12],
    ]);
    editor.setSelectedBufferRanges(ranges);
    const diff = t.mock.method(editor.getBuffer(), "getChangesToText");
    const remap = t.mock.method(TextBuffer.prototype, "setTextViaDiff");
    const handled = await hub
      .provideCodeFormatExecutor()
      .formatEditor(editor, { provider: "prettier" });
    assert.equal(handled, true);
    assert.deepEqual(
      engine.format.mock.calls.map((call) => call.arguments).map(([text]) => text),
      [source, source, source],
    );
    assert.deepEqual(
      engine.format.mock.calls
        .map((call) => call.arguments)
        .map(([, options]) => options.rangeStart),
      [0, 14, 28],
    );
    assert.equal(onSuccess.mock.callCount(), 1);
    assert.equal(remap.mock.callCount(), 0);
    assert.equal(diff.mock.callCount(), 0);
  });

  it("declines ignored or unsupported files without running the formatter", async () => {
    for (const fileInfo of [
      { inferredParser: "babel", ignored: true },
      { inferredParser: null, ignored: false },
    ]) {
      engine.getFileInfo.mock.mockImplementation(async () => fileInfo);
      const request = snapshot();
      assert.equal(await provider.canFormat(editor, request), false);
      assert.equal(await provider.formatEntireFile(editor, request), null);
    }
    assert.equal(engine.resolveConfig.mock.callCount(), 0);
    assert.equal(engine.format.mock.callCount(), 0);
  });

  it("declines an untitled buffer rather than guessing its parser from the grammar", async () => {
    const untitled = await lumine.workspace.open();
    try {
      const request = Object.freeze({
        text: untitled.getText(),
        path: undefined,
        signal: new AbortController().signal,
        isCurrent: () => true,
      });
      assert.equal(await provider.canFormat(untitled, request), false);
      assert.equal(await provider.formatEntireFile(untitled, request), null);
      assert.equal(resolveEngine.mock.callCount(), 0);
    } finally {
      untitled.destroy();
    }
  });

  it("applies the project dependency and config requirements to provider eligibility", async () => {
    lumine.config.set("prettier.requireProjectDependency", true);
    assert.equal(await provider.canFormat(editor, snapshot()), false);
    assert.equal(resolveEngine.mock.callCount(), 0);

    lumine.config.set("prettier.requireProjectDependency", false);
    lumine.config.set("prettier.requireConfig", true);
    engine.resolveConfig.mock.mockImplementation(async () => null);
    assert.equal(await provider.canFormat(editor, snapshot()), false);
    assert.equal(engine.format.mock.callCount(), 0);
  });

  it("does not inspect or format an already cancelled request", async () => {
    const controller = new AbortController();
    controller.abort();
    const request = snapshot({ signal: controller.signal });
    assert.equal(await provider.canFormat(editor, request), false);
    assert.equal(await provider.formatEntireFile(editor, request), null);
    assert.equal(resolveEngine.mock.callCount(), 0);
  });

  it("stops before worker requests when engine resolution finishes after cancellation", async () => {
    const controller = new AbortController();
    const request = snapshot({ signal: controller.signal });
    const pending = deferred();
    resolveEngine.mock.mockImplementation(() => pending.promise);
    const result = provider.canFormat(editor, request);
    controller.abort();
    pending.resolve(engine);
    assert.equal(await result, false);
    assert.equal(engine.getFileInfo.mock.callCount(), 0);
    assert.equal(engine.format.mock.callCount(), 0);
  });

  it("discards a stale formatting result before computing a diff", async (t) => {
    editor.setText("const  initial=1\n");
    const request = snapshot();
    const pending = deferred();
    engine.format.mock.mockImplementation(() => pending.promise);
    const diff = t.mock.method(editor.getBuffer(), "getChangesToText");
    assert.equal(await provider.canFormat(editor, request), true);
    const result = provider.formatEntireFile(editor, request);
    await flushMicrotasks();
    editor.setText("const  initial=1\nconst userAdded = 2\n");
    pending.resolve("const initial = 1;\n");

    assert.equal(await result, null);
    assert.equal(diff.mock.callCount(), 0);
    assert.equal(onSuccess.mock.callCount(), 0);
    assert.equal(onError.mock.callCount(), 0);
    assert.ok(editor.getText().includes("userAdded"));
  });

  it("invalidates a completed plan when the path changes", async () => {
    editor.setText("const  foo=1\n");
    engine.format.mock.mockImplementation(async () => "const foo = 1;\n");
    const result = await provider.formatEntireFile(editor, snapshot());
    editor.getBuffer().setPath(path.join(path.dirname(fixturePath), "renamed.js"));
    assert.equal(result.isCurrent(), false);
  });

  it("suppresses an aborted worker rejection and leaves the source alone", async () => {
    const controller = new AbortController();
    const request = snapshot({ signal: controller.signal });
    const pending = deferred();
    engine.format.mock.mockImplementation(() => pending.promise);
    assert.equal(await provider.canFormat(editor, request), true);
    const result = provider.formatEntireFile(editor, request);
    await flushMicrotasks();
    controller.abort();
    pending.reject(new Error("Worker request aborted"));
    assert.equal(await result, null);
    assert.equal(onError.mock.callCount(), 0);
    assert.equal(onSuccess.mock.callCount(), 0);
    assert.equal(editor.getText(), request.text);
  });

  it("lets the hub report formatter failures instead of applying an empty result", async () => {
    const error = Object.assign(new SyntaxError("Parse failure"), { loc: { line: 2, column: 5 } });
    engine.format.mock.mockImplementation(async () => {
      throw error;
    });
    const request = snapshot();
    await assert.rejects(
      provider.formatEntireFile(editor, request),
      (error) => error instanceof Error && error.message === "Parse failure",
    );
    assert.ok(
      onError.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [error, request])),
    );
    assert.equal(onSuccess.mock.callCount(), 0);
  });

  it(
    "formats a range in the whole document using UTF-16 offsets and syntax context",
    { timeout: 60000 },
    async (t) => {
      const source = 'const emoji = "😀";\r\nfunction example() {\r\n  return {a:1,b:2}\r\n}\r\n';
      editor.setText(source);
      const service = require("../../lib/prettier-service").createPrettierService();
      t.mock.method(service, "resolveConfig", async () => ({ endOfLine: "auto" }));
      const format = t.mock.method(service, "format");
      provider = createFormatProvider({ getPrettierInstance: () => service });
      const range = [
        [2, 10],
        [2, 17],
      ];
      const edits = await provider.formatCode(editor, range, snapshot());

      assert.equal(format.mock.calls.at(-1).arguments[0], source);
      assert.equal(format.mock.calls.at(-1).arguments[1].rangeStart, source.indexOf("a:1"));
      assert.equal(format.mock.calls.at(-1).arguments[1].rangeEnd, source.indexOf("a:1") + 7);
      assert.equal(format.mock.calls.at(-1).arguments[1].cursorOffset, undefined);
      assert.ok(applyToCopy(source, edits).includes("return { a: 1, b: 2 };\r\n"));
      assert.equal(editor.getText(), source);
    },
  );

  it(
    "remaps multiple selections after line expansion while leaving the middle unformatted",
    { timeout: 60000 },
    async (t) => {
      const source =
        "const  first={alpha:1,beta:2,gamma:3,delta:4}\n" +
        "const   untouched={b:2}\n" +
        "const  last={c:3}\n";
      editor.setText(source);
      const service = require("../../lib/prettier-service").createPrettierService();
      t.mock.method(service, "resolveConfig", async () => ({ printWidth: 30 }));
      provider = createFormatProvider({ getPrettierInstance: () => service });
      const ranges = [
        [
          [0, 0],
          [0, editor.lineTextForBufferRow(0).length],
        ],
        [
          [2, 0],
          [2, editor.lineTextForBufferRow(2).length],
        ],
      ];
      const remap = t.mock.method(TextBuffer.prototype, "setTextViaDiff");
      const result = await provider.formatCode(editor, ranges[0], snapshot({ ranges }));

      assert.equal(remap.mock.callCount(), 1);
      assert.ok(result.text.includes("const first = {\n"));
      assert.ok(result.text.includes("const   untouched={b:2}\n"));
      assert.ok(result.text.includes("const last = { c: 3 };\n"));
      assert.equal(applyToCopy(source, result.edits), result.text);
      assert.equal(result.isCurrent(), true);
      assert.equal(editor.getText(), source);
    },
  );
});
