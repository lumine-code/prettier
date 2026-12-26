const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Prettier project payload budgets", () => {
  it("counts native array indices including hidden data while ignoring named properties", () => {
    const { checkMessage } = require("../../lib/message-budget");
    const array = [undefined, null, "😀"];
    Object.defineProperty(array, "1", { value: "hidden", enumerable: false });
    Object.defineProperty(array, "unused", {
      get() {
        throw Error("Named property executed");
      },
      enumerable: true,
    });
    assert.equal(checkMessage(array) === array, true);
    assert.equal(JSON.stringify(array), '[null,"hidden","😀"]');
  });

  it("cancels streaming collection before returning a partial oversized plan", async (t) => {
    const { createCollectionBudget } = require("../../lib/project-budget");
    const collector = require("../../lib/collect-project-files");
    const fs = require("node:fs");
    t.mock.method(fs, "statSync", () => ({ isDirectory: () => true }));
    const cancel = t.mock.fn();
    t.mock.method(lumine.project, "crawl", (options) => {
      options.didFindPaths(["one.js", "two.js", "three.js"]);
      return Object.assign(Promise.resolve(), { cancel });
    });
    await assert.rejects(
      collector(["root"], false, { budget: createCollectionBudget({ maxFiles: 2 }) }),
      (error) => error instanceof Error && /budget/.test(error.message),
    );
    assert.ok(cancel.mock.callCount() > 0);
  });

  it("shares the total path budget and bounds complete diagnostic packets", () => {
    const { createCollectionBudget, createErrorReport } = require("../../lib/project-budget");
    const budget = createCollectionBudget({ maxUnits: 10 });
    budget.add("root", false);
    budget.add("a.js");
    assert.throws(
      () => budget.add("b.js"),
      (error) => error instanceof Error && /budget/.test(error.message),
    );
    const report = createErrorReport({ maxUnits: 20 });
    report.add("file", new Error("first"));
    report.add("file", new Error("second"));
    report.add("file", new Error("too much"));
    assert.deepEqual(report.result(2), {
      totalFormatted: 2,
      totalErrored: 3,
      errors: [
        { filePath: "file", message: "first" },
        { filePath: "file", message: "second" },
      ],
      omittedErrors: 1,
    });
    const long = createErrorReport();
    long.add("file", new Error("x".repeat(10000)));
    assert.equal(long.result().errors[0].message.length, 4096);
    assert.equal(long.result().errors[0].truncated, true);
  });

  it("checks formatted result descriptors without executing a plugin accessor", (t) => {
    const { checkResult } = require("../../lib/message-budget");
    const getter = t.mock.fn(() => {
      throw new Error("Unexpected allocation");
    });
    assert.throws(
      () =>
        checkResult(
          "formatWithCursor",
          Object.defineProperty({}, "formatted", { get: getter, enumerable: true }),
        ),
      (error) => error instanceof Error && /without getters/.test(error.message),
    );
    assert.equal(getter.mock.callCount(), 0);
    assert.doesNotThrow(() =>
      checkResult("formatWithCursor", { formatted: "😀\r\n", cursorOffset: 2 }),
    );
  });
});
