const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { execFileSync } = require("child_process");

const PROJECT_DIR = path.join(__dirname, "../../spec", "fixtures", "project");

describe("prettier", () => {
  let workspaceElement;

  async function pollUntil(condition, frames = 3000) {
    for (let i = 0; i < frames; i++) {
      if (condition()) return true;
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    return condition();
  }

  async function waitForFrames(frames = 30) {
    for (let i = 0; i < frames; i++) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
  }

  function git(cwd, ...args) {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    }).trimEnd();
  }

  function initializeRepository(directory, files) {
    git(directory, "init", "-q");
    git(directory, "config", "user.name", "Prettier Spec");
    git(directory, "config", "user.email", "prettier-spec@invalid.example");
    git(directory, "config", "core.autocrlf", "false");
    git(directory, "config", "commit.gpgsign", "false");
    for (const [name, contents] of Object.entries(files)) {
      fs.writeFileSync(path.join(directory, name), contents);
    }
    git(directory, "add", "--", ...Object.keys(files));
    git(directory, "commit", "-qm", "Initial fixture");
  }

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    workspaceElement = lumine.views.getView(lumine.workspace);
    globalThis.attachToDOM(workspaceElement);

    lumine.project.setPaths([PROJECT_DIR]);
    await lumine.packages.activatePackage("code-format");
    await lumine.packages.activatePackage("prettier");
  });

  afterEach(() => {
    // Shut down the shared prettier worker process between specs.
    require("../../lib/prettier-service").terminate();
  });

  describe("activation", () => {
    it("registers the workspace commands", () => {
      const commands = lumine.commands
        .findCommands({ target: workspaceElement })
        .map((command) => command.name);

      assert.ok(!commands.includes("prettier:format"));
      assert.ok(!commands.includes("prettier:format-selected"));
      assert.ok(commands.includes("prettier:format-projects"));
      assert.ok(commands.includes("prettier:show-diagnostics"));
    });

    it("terminates an outstanding project task when a targeted file switches to None", async (t) => {
      const { Task } = require("lumine");
      const task = { on() {}, terminate: t.mock.fn() };
      t.mock.method(Task, "once", () => task);
      const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
      const editor = await lumine.workspace.open(path.join(PROJECT_DIR, "messy.js"));
      try {
        const request = lumine.commands.dispatch(workspaceElement, "prettier:format-projects");
        assert.equal(await pollUntil(() => Task.once.mock.callCount() === 1), true);
        await request;
        editor.setGrammar(lumine.grammars.nullGrammar);
        assert.equal(task.terminate.mock.callCount(), 1);
        Task.once.mock.calls.at(-1).arguments.at(-1)();
        assert.equal(warning.mock.callCount(), 0);
      } finally {
        editor.destroy();
      }
    });

    it("terminates a project task when its file is added to the workspace already using None", async (t) => {
      const { Task } = require("lumine");
      const task = { on() {}, terminate: t.mock.fn() };
      t.mock.method(Task, "once", () => task);
      const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
      const request = lumine.commands.dispatch(workspaceElement, "prettier:format-projects");
      assert.equal(await pollUntil(() => Task.once.mock.callCount() === 1), true);
      await request;
      const editor = lumine.workspace.buildTextEditor();
      editor.getBuffer().setPath(path.join(PROJECT_DIR, "messy.js"));
      lumine.grammars.assignGrammar(editor, lumine.grammars.nullGrammar);
      try {
        lumine.workspace.getActivePane().addItem(editor);
        assert.equal(task.terminate.mock.callCount(), 1);
        Task.once.mock.calls.at(-1).arguments.at(-1)();
        assert.equal(warning.mock.callCount(), 0);
      } finally {
        editor.destroy();
      }
    });

    it("stops a task when a surviving split with None takes over a targeted path", async (t) => {
      const { Task } = require("lumine");
      const task = { on() {}, terminate: t.mock.fn() };
      t.mock.method(Task, "once", () => task);
      const editor = await lumine.workspace.open();
      lumine.grammars.assignGrammar(editor, lumine.grammars.nullGrammar);
      const split = editor.copy();
      lumine.workspace.getActivePane().splitRight({ items: [split] });
      try {
        await lumine.commands.dispatch(workspaceElement, "prettier:format-projects");
        assert.equal(Task.once.mock.callCount(), 1);
        editor.destroy();
        assert.equal(task.terminate.mock.callCount(), 0);
        split.getBuffer().setPath(path.join(PROJECT_DIR, "messy.js"));
        assert.equal(split.getGrammar(), lumine.grammars.nullGrammar);
        assert.equal(task.terminate.mock.callCount(), 1);
      } finally {
        if (!editor.isDestroyed()) editor.destroy();
        if (!split.isDestroyed()) split.destroy();
      }
    });

    it("omits closed files associated with None from its worker inputs", async (t) => {
      const { Task } = require("lumine");
      const previous = lumine.config.get("core.customFileTypes");
      const events = new Map();
      const task = {
        on(name, callback) {
          events.set(name, callback);
        },
        terminate() {},
      };
      t.mock.method(Task, "once", () => task);
      try {
        lumine.config.set("core.customFileTypes", {
          [lumine.grammars.nullGrammar.scopeName]: ["js"],
        });
        const request = lumine.commands.dispatch(workspaceElement, "prettier:format-projects");
        assert.equal(await pollUntil(() => Task.once.mock.callCount() === 1), true);
        await request;
        const projects = Task.once.mock.calls.at(-1).arguments[1];
        assert.ok(
          !projects
            .flatMap((project) => project.files)
            .includes(path.join(PROJECT_DIR, "messy.js")),
        );
        events.get("prettier:format-done")({ totalFormatted: 0, totalErrored: 0, errors: [] });
      } finally {
        if (previous === undefined) lumine.config.unset("core.customFileTypes");
        else lumine.config.set("core.customFileTypes", previous);
      }
    });
  });

  describe("prettier:format", () => {
    it("formats the active editor with the bundled Prettier", { timeout: 60000 }, async () => {
      const editor = await lumine.workspace.open(path.join(PROJECT_DIR, "messy.js"));
      const original = editor.getText();

      lumine.commands.dispatch(editor.element, "prettier:format");

      const changed = await pollUntil(() => editor.getText() !== original);
      assert.equal(changed, true);
      assert.equal(editor.getText(), "const foo = { a: 1 };\nmodule.exports = foo;\n");
    });

    it("warns when no parser exists for the file type", { timeout: 60000 }, async () => {
      const editor = await lumine.workspace.open(path.join(PROJECT_DIR, "unknown.xyz"));
      lumine.commands.dispatch(editor.element, "prettier:format");

      const warned = await pollUntil(() =>
        lumine.notifications
          .getNotifications()
          .some((notification) => notification.getMessage().includes("No formatter available")),
      );
      assert.equal(warned, true);
    });
  });

  describe("shared hub integration", () => {
    it(
      "formats an observed file on save even when the hub's switch is off",
      { timeout: 60000 },
      async () => {
        const editor = await lumine.workspace.open(path.join(PROJECT_DIR, "messy.js"));
        const source = "const  observed={answer:1}\n";
        editor.setText(source);
        lumine.config.set("code-format.formatOnSave", false);
        // Warm the lazy engine without changing or saving the fixture on disk.
        const main = lumine.packages.getActivePackage("prettier").mainModule;
        const request = {
          text: source,
          path: editor.getPath(),
          reason: "manual",
          signal: new AbortController().signal,
          isCurrent: () => editor.getText() === source,
        };
        await main.provideCodeFormatFile().canFormat(editor, request);
        lumine.commands.dispatch(editor.element, "code-format:toggle-observed");
        const manager = lumine.packages.getActivePackage("code-format").mainModule.manager;
        await manager.formatOnSave(editor);
        assert.equal(editor.getText(), "const observed = { answer: 1 };\n");
        lumine.commands.dispatch(workspaceElement, "code-format:clear-all-observed-files");
      },
    );

    it(
      "applies the Prettier provider through the generic command in one undo",
      { timeout: 60000 },
      async () => {
        const editor = await lumine.workspace.open(path.join(PROJECT_DIR, "messy.js"));
        const source = "const  shared={answer:2}\n";
        editor.setText(source);
        editor.getBuffer().clearUndoStack();
        lumine.config.set("code-format.defaultProvider", "prettier");
        const manager = lumine.packages.getActivePackage("code-format").mainModule.manager;
        assert.equal(await manager.formatCommand({ target: lumine.views.getView(editor) }), true);
        assert.equal(editor.getText(), "const shared = { answer: 2 };\n");
        editor.undo();
        assert.equal(editor.getText(), source);
      },
    );
  });

  describe("prettier:show-diagnostics", () => {
    it("shows a diagnostics notification", { timeout: 60000 }, async () => {
      await lumine.workspace.open(path.join(PROJECT_DIR, "messy.js"));
      lumine.commands.dispatch(workspaceElement, "prettier:show-diagnostics");

      const notified = await pollUntil(() =>
        lumine.notifications
          .getNotifications()
          .some((notification) => notification.getMessage().includes("diagnostics")),
      );
      assert.equal(notified, true);
    });
  });

  describe("Git index safety", () => {
    let tempDir;

    beforeEach(() => {
      tempDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "prettier-git-")));
    });

    afterEach(() => {
      lumine.config.set("code-format.formatOnSave", false);
      lumine.project.setPaths([PROJECT_DIR]);
      for (const editor of lumine.workspace.getTextEditors()) {
        if (editor.getPath()?.startsWith(tempDir)) editor.destroy();
      }
      try {
        fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch {
        // Windows can keep short-lived Git or file-watcher handles open after a spec.
      }
    });

    it(
      "preserves partially staged content when formatting on save",
      { timeout: 60000 },
      async () => {
        const fileName = "partial.js";
        const filePath = path.join(tempDir, fileName);
        initializeRepository(tempDir, { [fileName]: "const value = 1;\n" });
        fs.writeFileSync(filePath, "const value = 2;\n");
        git(tempDir, "add", "--", fileName);
        const stagedHash = git(tempDir, "rev-parse", `:${fileName}`);

        lumine.config.set("code-format.formatOnSave", true);
        const editor = await lumine.workspace.open(filePath);
        editor.setText("const  value={answer:3}\n");
        await editor.save();

        await waitForFrames();
        assert.equal(editor.getText(), "const value = { answer: 3 };\n");
        assert.equal(git(tempDir, "rev-parse", `:${fileName}`), stagedHash);
        assert.equal(git(tempDir, "status", "--short", "--", fileName), `MM ${fileName}`);
      },
    );

    it("leaves project formatting unstaged", { timeout: 60000 }, async () => {
      const fileName = "project.js";
      const filePath = path.join(tempDir, fileName);
      initializeRepository(tempDir, { [fileName]: "const  project={answer:1}\n" });
      const indexHash = git(tempDir, "rev-parse", `:${fileName}`);
      lumine.project.setPaths([tempDir]);

      lumine.commands.dispatch(workspaceElement, "prettier:format-projects");

      const finished = await pollUntil(() =>
        lumine.notifications
          .getNotifications()
          .some((notification) => notification.getMessage().includes("Formatted 1 file(s)")),
      );
      assert.equal(finished, true);
      assert.equal(fs.readFileSync(filePath, "utf8"), "const project = { answer: 1 };\n");
      assert.equal(git(tempDir, "rev-parse", `:${fileName}`), indexHash);
      assert.equal(git(tempDir, "status", "--short", "--", fileName), ` M ${fileName}`);
      assert.equal(git(tempDir, "diff", "--cached", "--name-only", "--", fileName), "");
    });

    it(
      "keeps an untracked file untracked after formatting on save",
      { timeout: 60000 },
      async () => {
        initializeRepository(tempDir, { "tracked.txt": "fixture\n" });
        const fileName = "untracked.js";
        const filePath = path.join(tempDir, fileName);
        fs.writeFileSync(filePath, "const  loose={answer:1}\n");
        lumine.config.set("code-format.formatOnSave", true);
        const editor = await lumine.workspace.open(filePath);

        await editor.save();

        await waitForFrames();
        assert.equal(editor.getText(), "const loose = { answer: 1 };\n");
        assert.equal(git(tempDir, "status", "--short", "--", fileName), `?? ${fileName}`);
      },
    );
  });
});
