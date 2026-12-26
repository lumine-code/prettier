const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

describe("Prettier atomic project writes", () => {
  let directory, file, snapshot, writeFormattedFile;
  const original = "const  żółć='😀';\r\n";
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "prettier-atomic-"));
    file = path.join(directory, "source.js");
    fs.writeFileSync(file, original);
    snapshot = require("../../lib/bounded-file").readBoundedFile(file, 1024);
    ({ writeFormattedFile } = require("../../lib/atomic-file"));
  });
  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

  it("keeps the original file after a partial temporary write fails", async (t) => {
    const write = fs.writeFileSync;
    t.mock.method(fs, "writeFileSync", (target, ...args) => {
      if (typeof target === "number") {
        write(target, "partial");
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      }
      return write(target, ...args);
    });
    await assert.rejects(
      writeFormattedFile(file, "formatted", snapshot),
      (error) => error instanceof Error && error.message === "disk full",
    );
    assert.equal(fs.readFileSync(file, "utf8"), original);
    assert.deepEqual(fs.readdirSync(directory), ["source.js"]);
  });

  it("keeps the original file after atomic replacement fails", async (t) => {
    t.mock.method(fs, "renameSync", () => {
      throw new Error("replacement failed");
    });
    await assert.rejects(
      writeFormattedFile(file, "formatted", snapshot),
      (error) => error instanceof Error && error.message === "replacement failed",
    );
    assert.equal(fs.readFileSync(file, "utf8"), original);
    assert.deepEqual(fs.readdirSync(directory), ["source.js"]);
  });

  it("rechecks source content and identity after staging before publishing", async (t) => {
    const sync = fs.fsyncSync;
    t.mock.method(fs, "fsyncSync", (fd) => {
      sync(fd);
      fs.writeFileSync(file, "external change");
    });
    const rename = t.mock.method(fs, "renameSync");
    await assert.rejects(
      writeFormattedFile(file, "formatted", snapshot),
      (error) => error instanceof Error && /Source changed/.test(error.message),
    );
    assert.equal(rename.mock.callCount(), 0);
    assert.equal(fs.readFileSync(file, "utf8"), "external change");
    assert.deepEqual(fs.readdirSync(directory), ["source.js"]);
  });

  it("preserves a symlinked directory and target permissions", async () => {
    const real = path.join(directory, "real"),
      link = path.join(directory, "link");
    fs.mkdirSync(real);
    const target = path.join(real, "source.js");
    fs.writeFileSync(target, original);
    if (process.platform !== "win32") fs.chmodSync(target, 0o640);
    fs.symlinkSync(real, link, "junction");
    const linkedFile = path.join(link, "source.js");
    const read = require("../../lib/bounded-file").readBoundedFile(linkedFile, 1024);
    await writeFormattedFile(linkedFile, "formatted\r\n😀", read);
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(target, "utf8"), "formatted\r\n😀");
    assert.equal(fs.statSync(target).mode & 0o777, read.stat.mode & 0o777);
    assert.deepEqual(fs.readdirSync(real), ["source.js"]);
  });

  it("updates the file symlink target and refuses a retargeted link", async (t) => {
    const link = path.join(directory, "source-link.js");
    try {
      fs.symlinkSync(file, link, "file");
    } catch (error) {
      if (process.platform === "win32" && ["EPERM", "EACCES"].includes(error.code)) {
        t.skip("This Windows host does not permit file symlinks.");
        return;
      }
      throw error;
    }
    const read = require("../../lib/bounded-file").readBoundedFile;
    await writeFormattedFile(link, "formatted", read(link, 1024));
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(file, "utf8"), "formatted");
    const previous = read(link, 1024),
      other = path.join(directory, "other.js");
    fs.writeFileSync(other, "keep other");
    const sync = fs.fsyncSync;
    t.mock.method(fs, "fsyncSync", (fd) => {
      sync(fd);
      fs.unlinkSync(link);
      fs.symlinkSync(other, link, "file");
    });
    await assert.rejects(
      writeFormattedFile(link, "must not publish", previous),
      (error) => error instanceof Error && /Source changed/.test(error.message),
    );
    assert.equal(fs.readFileSync(file, "utf8"), "formatted");
    assert.equal(fs.readFileSync(other, "utf8"), "keep other");
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.deepEqual(
      fs.readdirSync(directory).filter((name) => name.endsWith("prettier-tmp")),
      [],
    );
  });
});
