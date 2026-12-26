const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

describe("Prettier worker service", () => {
  let workerService, directory, enginePath;

  beforeEach(async () => {
    await lumine.packages.activatePackage(path.resolve(__dirname, "../.."));
    // Lifecycle specs unload package modules; acquire the current generation.
    workerService = require("../../lib/prettier-service");
    workerService.terminate();
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "prettier-worker-spec-"));
    enginePath = path.join(directory, "engine.cjs");
    fs.writeFileSync(
      enginePath,
      `const fs = require("fs");
module.exports = {
  format(source, options) {
    if (source === "pending") {
      fs.writeFileSync(options.filepath, "started");
      return new Promise(() => {});
    }
    if (source === "disconnect") {
      fs.writeFileSync(options.filepath, String(process.pid));
      process.on("SIGTERM", () => {});
      setTimeout(() => process.exit(0), 15_000);
      process.disconnect();
      return new Promise(() => {});
    }
    if (source === "disconnect-when-idle") {
      fs.writeFileSync(options.filepath + ".pid", String(process.pid));
      const poll = setInterval(() => {
        if (!fs.existsSync(options.filepath)) return;
        clearInterval(poll);
        setTimeout(() => process.exit(0), 15_000);
        process.disconnect();
      }, 10);
    }
    return "formatted: " + source;
  }
};
`,
    );
  });

  afterEach(() => {
    workerService.terminate();
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  async function waitForProcessExit(filePath) {
    const pid = Number(fs.readFileSync(filePath, "utf8"));
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid fixture process ID");
    await conditionPromise(
      () => {
        try {
          process.kill(pid, 0);
          return false;
        } catch (error) {
          if (error.code === "ESRCH") return true;
          throw error;
        }
      },
      "the detached Prettier process to exit",
      5000,
    );
  }

  it("rejects all requests on IPC loss and starts a fresh worker", async () => {
    const engine = workerService.createPrettierService(enginePath);
    const marker = path.join(directory, "pending.started");
    const waiting = engine.format("pending", { filepath: marker }).catch((error) => error);
    await conditionPromise(() => fs.existsSync(marker));
    const pidFile = path.join(directory, "disconnected.pid");
    const disconnecting = engine
      .format("disconnect", { filepath: pidFile })
      .catch((error) => error);

    assert.deepEqual(
      (await Promise.all([waiting, disconnecting])).map((error) => error.message),
      ["Prettier worker disconnected.", "Prettier worker disconnected."],
    );
    const [replacement] = await Promise.all([
      engine.format("replacement", {}),
      waitForProcessExit(pidFile),
    ]);
    assert.equal(replacement, "formatted: replacement");
  });

  it("retires an idle worker that disconnects while it is still running", async () => {
    const engine = workerService.createPrettierService(enginePath);
    const trigger = path.join(directory, "disconnect");
    assert.equal(
      await engine.format("disconnect-when-idle", { filepath: trigger }),
      "formatted: disconnect-when-idle",
    );

    fs.writeFileSync(trigger, "disconnect");
    await waitForProcessExit(trigger + ".pid");
    assert.equal(await engine.format("replacement", {}), "formatted: replacement");
  });

  it("abandons an executing request promptly when aborted and keeps later requests usable", async () => {
    const engine = workerService.createPrettierService(enginePath);
    const controller = new AbortController();
    const marker = path.join(directory, "aborted.started");
    const outcome = engine.format("pending", { filepath: marker }, controller.signal).then(
      () => null,
      (error) => error,
    );
    // The engine has begun an operation that will never answer. Cancellation
    // must settle independently of a worker response or a save timeout.
    await conditionPromise(() => fs.existsSync(marker));
    const reason = new Error("Request was superseded.");
    controller.abort(reason);

    assert.equal(await outcome, reason);
    assert.equal(await engine.format("next", {}), "formatted: next");
  });

  it("terminates CPU-bound cancelled work before starting a replacement engine", async () => {
    fs.writeFileSync(
      enginePath,
      `const fs = require("fs"); module.exports = {
      format(source, options) { if (source === "spin") {
        fs.writeFileSync(options.filepath, "started"); while (true) {}
      } return "ready: " + source; }
    };`,
    );
    const engine = workerService.createPrettierService(enginePath);
    const controller = new AbortController();
    const marker = path.join(directory, "spin.started");
    const outcome = engine
      .format("spin", { filepath: marker }, controller.signal)
      .catch((error) => error);
    await conditionPromise(() => fs.existsSync(marker));
    controller.abort(new Error("cancelled spin"));
    assert.equal((await outcome).message, "cancelled spin");
    assert.equal(await engine.format("next", {}), "ready: next");
  });

  it("checks input and result budgets on both sides of IPC and recovers", async () => {
    fs.writeFileSync(
      enginePath,
      `module.exports = { format(source) {
      return source === "large-output" ? "x".repeat(16 * 1024 * 1024 + 1) : source;
    }};`,
    );
    const engine = workerService.createPrettierService(enginePath);
    await assert.rejects(
      engine.format("x".repeat(8 * 1024 * 1024 + 1), {}),
      (error) => error instanceof Error && /budget/.test(error.message),
    );
    const error = await engine.format("large-output", {}).catch((failure) => failure);
    assert.equal(error.code, "ERR_PRETTIER_BUDGET");
    assert.equal(await engine.format("next", {}), "next");
  });

  it("rejects sparse giant arrays, accessor config and escaped aggregate expansion before IPC", async (t) => {
    const engine = workerService.createPrettierService(enginePath);
    await assert.rejects(
      engine.format("small", { list: new Array(600000000) }),
      (error) => error instanceof Error && /budget/.test(error.message),
    );
    const get = t.mock.fn(() => {
      throw new Error("should not execute");
    });
    await assert.rejects(
      engine.format("small", Object.defineProperty({}, "unsafe", { enumerable: true, get })),
      (error) => error instanceof Error && /getters/.test(error.message),
    );
    assert.equal(get.mock.callCount(), 0);
    const part = "\u0000".repeat(4 * 1024 * 1024);
    await assert.rejects(
      engine.format("small", { repeated: [part, part, part, part, part] }),
      (error) => error instanceof Error && /budget/.test(error.message),
    );
    assert.equal(await engine.format("next", {}), "formatted: next");
  });

  it("rejects every outstanding request on termination and starts a clean replacement worker", async () => {
    const engine = workerService.createPrettierService(enginePath);
    const markers = ["first.started", "second.started"].map((name) => path.join(directory, name));
    const outcomes = markers.map((filepath) =>
      engine.format("pending", { filepath }).then(
        () => null,
        (error) => error,
      ),
    );
    await conditionPromise(() => markers.every((marker) => fs.existsSync(marker)));

    workerService.terminate();
    const next = engine.format("replacement", {});

    assert.deepEqual(
      (await Promise.all(outcomes)).map((error) => error?.message),
      ["Prettier worker terminated.", "Prettier worker terminated."],
    );
    assert.equal(await next, "formatted: replacement");
  });

  it("rejects hidden indexed getters and inherited array serializers before native IPC", async (t) => {
    const engine = workerService.createPrettierService(enginePath);
    const getter = t.mock.fn(() => {
      throw new Error("Native getter executed");
    });
    const array = [];
    Object.defineProperty(array, "0", { get: getter, enumerable: false });
    await assert.rejects(
      engine.format("small", { array }),
      (error) => error instanceof Error && /getters/.test(error.message),
    );
    assert.equal(getter.mock.callCount(), 0);
    const serializer = t.mock.fn(() => {
      throw new Error("Native serializer executed");
    });
    const inherited = [];
    Object.setPrototypeOf(inherited, { toJSON: serializer });
    await assert.rejects(
      engine.format("small", { inherited }),
      (error) => error instanceof Error && /plain JSON/.test(error.message),
    );
    assert.equal(serializer.mock.callCount(), 0);
    const large = [];
    Object.defineProperty(large, "0", {
      value: "\u0000".repeat(4 * 1024 * 1024),
      enumerable: false,
    });
    await assert.rejects(
      engine.format("small", { repeated: [large, large, large, large, large] }),
      (error) => error instanceof Error && /budget/.test(error.message),
    );
    assert.equal(await engine.format("next", {}), "formatted: next");
  });

  it("retains the real parser error location across worker IPC and still formats the next request", async () => {
    const engine = workerService.createPrettierService();
    const error = await engine.format("const =", { parser: "babel" }).then(
      () => null,
      (failure) => failure,
    );

    assert.equal(error instanceof Error, true);
    assert.equal(error.name, "SyntaxError");
    assert.equal(error.loc.start.line, 1);
    assert.equal(typeof error.loc.start.column, "number");
    assert.ok(error.message.includes("Unexpected token"));
    assert.equal(await engine.format("const value=1", { parser: "babel" }), "const value = 1;\n");
  });

  it("shares an ESM engine's asynchronous initialization across simultaneous requests", async () => {
    enginePath = path.join(directory, "engine # percent%.mjs");
    const marker = path.join(directory, "evaluations.txt");
    fs.writeFileSync(
      enginePath,
      `import fs from "node:fs";
const marker = new URL("./evaluations.txt", import.meta.url);
fs.appendFileSync(marker, "initialized\\n");
await new Promise(resolve => setTimeout(resolve, 30));
export async function format(source) { return "esm: " + source; }
`,
    );
    const engine = workerService.createPrettierService(enginePath);
    assert.deepEqual(await Promise.all([engine.format("one", {}), engine.format("two", {})]), [
      "esm: one",
      "esm: two",
    ]);
    assert.equal(fs.readFileSync(marker, "utf8"), "initialized\n");
  });

  it("recovers from a missing engine after the project provides it", async () => {
    const missing = path.join(directory, "installed-later.mjs");
    const engine = workerService.createPrettierService(missing);
    await assert.rejects(engine.format("before", {}));
    fs.writeFileSync(missing, 'export default { format: source => "installed: " + source };');
    assert.equal(await engine.format("after", {}), "installed: after");
  });

  it("settles cancellation while an ESM engine is still initializing", async () => {
    enginePath = path.join(directory, "gated-engine.mjs");
    const started = path.join(directory, "import.started");
    const ready = path.join(directory, "import.ready");
    fs.writeFileSync(
      enginePath,
      `import fs from "node:fs";
const ready = new URL("./import.ready", import.meta.url);
fs.writeFileSync(new URL("./import.started", import.meta.url), "started");
while (!fs.existsSync(ready)) await new Promise(resolve => setTimeout(resolve, 10));
export default { format: source => "ready: " + source };
`,
    );
    const engine = workerService.createPrettierService(enginePath);
    const controller = new AbortController();
    const pending = engine.format("old", {}, controller.signal).catch((error) => error);
    await conditionPromise(() => fs.existsSync(started));
    const reason = new Error("Formatting was cancelled during engine initialization.");
    controller.abort(reason);
    assert.equal(await pending, reason);
    fs.writeFileSync(ready, "ready");
    assert.equal(await engine.format("next", {}), "ready: next");
  });
});
