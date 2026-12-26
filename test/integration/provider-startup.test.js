const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Prettier provider startup", () => {
  let main, factory, implementation;

  beforeEach(async (t) => {
    main = (await lumine.packages.activatePackage("prettier")).mainModule;
    implementation = {
      canFormat: t.mock.fn(async () => true),
      formatEntireFile: t.mock.fn(async () => []),
      formatCode: t.mock.fn(async () => []),
    };
    factory = t.mock.method(
      require("../../lib/format-provider"),
      "createFormatProvider",
      () => implementation,
    );
  });

  it("publishes one lightweight facade and creates its formatter on the first request", async () => {
    const file = main.provideCodeFormatFile();
    const range = main.provideCodeFormatRange();
    assert.equal(file, range);
    assert.equal(file.packageName, "prettier");
    assert.equal(file.priority, 1);
    assert.equal(factory.mock.callCount(), 0);

    const editor = {};
    const request = {};
    const selection = [
      [0, 0],
      [1, 0],
    ];
    assert.equal(await file.canFormat(editor, request), true);
    assert.deepEqual(await file.formatEntireFile(editor, request), []);
    assert.deepEqual(await range.formatCode(editor, selection, request), []);
    assert.equal(factory.mock.callCount(), 1);
    assert.deepEqual(
      implementation.canFormat.mock.calls.map((call) => call.arguments),
      [[editor, request]],
    );
    assert.deepEqual(
      implementation.formatEntireFile.mock.calls.map((call) => call.arguments),
      [[editor, request]],
    );
    assert.deepEqual(
      implementation.formatCode.mock.calls.map((call) => call.arguments),
      [[editor, selection, request]],
    );
  });

  it("does not start a retired formatter when an old provider is called after reactivation", async () => {
    const retired = main.provideCodeFormatFile();
    await lumine.packages.deactivatePackage("prettier");
    main = (await lumine.packages.activatePackage("prettier")).mainModule;

    assert.notEqual(main.provideCodeFormatFile(), retired);
    assert.equal(await retired.canFormat({}, {}), false);
    assert.equal(await retired.formatEntireFile({}, {}), null);
    assert.equal(await retired.formatCode({}, [], {}), null);
    assert.equal(factory.mock.callCount(), 0);
  });
});
