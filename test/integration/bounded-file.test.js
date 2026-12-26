const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

describe("Prettier bounded disk inputs", () => {
  let directory, readBoundedFile;
  beforeEach(() => {
    ({ readBoundedFile } = require("../../lib/bounded-file"));
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "prettier-file-"));
  });
  afterEach(() => fs.rmSync(directory, { force: true, recursive: true }));

  it("rejects oversized stat metadata before allocating file contents", (t) => {
    const file = path.join(directory, "large.js");
    fs.writeFileSync(file, "");
    fs.truncateSync(file, 25 * 1024 * 1024);
    const read = t.mock.method(fs, "readSync");
    assert.throws(
      () => readBoundedFile(file, 8 * 1024 * 1024),
      (error) => error instanceof Error && /budget/.test(error.message),
    );
    assert.equal(read.mock.callCount(), 0);
  });

  it("bounds decoded units and preserves multibyte characters crossing disk chunks", () => {
    const file = path.join(directory, "source.js");
    const text = "x".repeat(65535) + "😀é\r\n";
    fs.writeFileSync(file, text);
    assert.equal(readBoundedFile(file, text.length).text, text);
    assert.throws(
      () => readBoundedFile(file, text.length - 1),
      (error) => error instanceof Error && /budget/.test(error.message),
    );
  });

  it("verifies the entire decoded source across chunks even when file metadata matches", () => {
    const { verifyBoundedFile } = require("../../lib/bounded-file");
    const file = path.join(directory, "source.js");
    const text = "x".repeat(65535) + "😀é\r\n";
    fs.writeFileSync(file, text);
    const source = readBoundedFile(file, text.length);
    assert.doesNotThrow(() => verifyBoundedFile(file, text.length, source));
    for (const previous of [text.slice(0, -1) + "x", text + "x", text.slice(0, -1)]) {
      assert.throws(
        () => verifyBoundedFile(file, text.length, { ...source, text: previous }),
        (error) => error instanceof Error && /Source changed/.test(error.message),
      );
    }
  });
});
