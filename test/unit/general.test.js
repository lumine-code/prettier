const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const { someGlobsMatchFilePath, isPresent, getDirFromFilePath } = require("../../lib/general");

describe("prettier glob matching", () => {
  it("matches a glob against a path built with the platform separator", () => {
    const filePath = ["", "proj", "dist", "bundle.js"].join(path.sep);

    assert.equal(someGlobsMatchFilePath(["**/dist/**"], filePath), true);
  });

  it("matches a glob against a forward-slash path on any platform", () => {
    assert.equal(someGlobsMatchFilePath(["**/dist/**"], "/proj/dist/bundle.js"), true);
  });

  // The regression that made this spec worth writing: `picomatch.isMatch` is the
  // raw matcher and does not normalize separators, so a Windows path silently
  // stopped matching when minimatch was replaced.
  it("matches a glob against a backslash path", () => {
    assert.equal(
      someGlobsMatchFilePath(["**/dist/**"], "C:\\proj\\dist\\bundle.js"),
      process.platform === "win32",
    );
  });

  it("matches on the basename alone", () => {
    const filePath = ["", "proj", "src", "index.js"].join(path.sep);

    assert.equal(someGlobsMatchFilePath(["index.js"], filePath), true);
  });

  it("does not match an unrelated glob", () => {
    assert.equal(someGlobsMatchFilePath(["**/build/**"], "/proj/dist/bundle.js"), false);
  });

  it("reports no match for an absent path", () => {
    assert.equal(someGlobsMatchFilePath(["**"], ""), false);
    assert.equal(someGlobsMatchFilePath(["**"], undefined), false);
  });

  it("reports presence of values and lengths", () => {
    assert.equal(isPresent("a"), true);
    assert.equal(isPresent(""), false);
    assert.equal(isPresent(undefined), false);
  });

  it("takes the directory of a file path", () => {
    const filePath = ["", "proj", "src", "index.js"].join(path.sep);

    assert.equal(getDirFromFilePath(filePath), ["", "proj", "src"].join(path.sep));
    assert.equal(getDirFromFilePath(""), undefined);
  });
});
