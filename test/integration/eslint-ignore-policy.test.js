const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("Prettier .eslintignore eligibility", () => {
  let directory, temporaryRoot, editor, originalPaths, createFormatProvider;

  beforeEach(async (t) => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    for (const method of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      t.mock.method(lumine.shell, method, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    temporaryRoot = fs.realpathSync.native(os.tmpdir());
    directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(temporaryRoot, "prettier-ignore-policy-")),
    );
    originalPaths = lumine.project.getPaths();
    lumine.project.setPaths([directory]);
    await lumine.packages.activatePackage("prettier");
    ({ createFormatProvider } = require("../../lib/format-provider"));
    lumine.config.set("prettier.requireProjectDependency", false);
    lumine.config.set("prettier.requireConfig", false);
    lumine.config.set("prettier.useGlobalPrettier", false);
    lumine.config.set("prettier.respectEslintignore", true);
  });

  afterEach(() => {
    editor?.destroy();
    require("../../lib/prettier-service").terminate();
    lumine.project.setPaths(originalPaths);
    const relative = path.relative(temporaryRoot, fs.realpathSync.native(directory));
    if (
      !relative ||
      path.isAbsolute(relative) ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`)
    )
      throw new Error("Unsafe ignore fixture cleanup");
    fs.rmSync(directory, { recursive: true, force: true });
  });

  async function eligible(name, rules) {
    fs.writeFileSync(path.join(directory, ".eslintignore"), rules);
    const filePath = path.join(directory, name);
    fs.writeFileSync(filePath, "const value=1\n");
    editor = await lumine.workspace.open(filePath);
    const text = editor.getText();
    const request = {
      text,
      path: filePath,
      signal: new AbortController().signal,
      isCurrent: () =>
        !editor.isDestroyed() && editor.getText() === text && editor.getPath() === filePath,
    };
    return createFormatProvider().canFormat(editor, request);
  }

  it("allows a file re-included by a later negative rule", async () => {
    assert.equal(await eligible("keep.js", "*.js\n!keep.js\n"), true);
  });

  it("keeps unrelated files eligible when an exception names a different file", async () => {
    assert.equal(await eligible("ordinary.js", "generated.js\n!keep.js\n"), true);
  });

  it("still declines a file matched by the positive ignore rule", async () => {
    assert.equal(await eligible("generated.js", "generated.js\n!keep.js\n"), false);
  });
});
