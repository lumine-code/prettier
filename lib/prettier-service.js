const { fork } = require("child_process");
const path = require("path");
const { readBoundedFile } = require("./bounded-file");
const { log } = require("./log");
const { checkMessage, checkRequest, checkResult, budgetError } = require("./message-budget");

let child;
let nextId = 0;
const pending = new Map();
const disconnected = () => new Error("Prettier worker disconnected.");

function ensureChild() {
  if (child?.connected === false) child.retire(disconnected());
  if (child) return child;
  const worker = fork(path.join(__dirname, "prettier-worker.js"), [], {
    silent: true,
    execArgv: ["--max-old-space-size=768"],
    env: {
      ...process.env,
      ELECTRON_ENABLE_LOGGING: "0",
      CHROME_LOG_FILE: process.platform === "win32" ? "nul" : "/dev/null",
    },
  });
  child = worker;
  worker.stdout?.resume();
  worker.stderr?.resume();
  worker.retire = (error) => {
    if (child !== worker) return;
    child = null;
    worker.removeListener("message", receive);
    for (const [id, request] of pending) {
      if (request.worker !== worker) continue;
      pending.delete(id);
      request.cleanup();
      request.reject(error);
    }
    if (worker.exitCode == null && worker.signalCode == null)
      worker.kill(worker.connected === false ? "SIGKILL" : undefined);
  };
  const retireAbandoned = () => {
    if (worker.abandoned && ![...pending.values()].some((request) => request.worker === worker))
      worker.retire(new Error("Prettier worker retired after cancellation."));
  };
  worker.retireAbandoned = retireAbandoned;
  function receive({ id, result, error }) {
    const p = pending.get(id);
    if (!p || p.worker !== worker) return;
    pending.delete(id);
    p.cleanup();
    if (error)
      p.reject(
        Object.assign(new Error(error.message ?? error), typeof error === "object" ? error : {}),
      );
    else {
      try {
        checkResult(p.method, result);
        checkMessage(result);
        p.resolve(result);
      } catch (failure) {
        p.reject(failure);
      }
    }
    retireAbandoned();
  }
  worker.on("message", receive);
  worker.once("disconnect", () => worker.retire(disconnected()));
  worker.on("error", (err) => {
    if (child !== worker) return;
    log("Prettier child process error:", err.message);
    worker.retire(err);
  });
  worker.once("exit", (code) => {
    if (child !== worker) return;
    if (code !== 0 && code !== null) {
      log("Prettier child process exited with code:", code);
    }
    worker.retire(new Error(`Prettier worker exited (${code ?? "terminated"}).`));
  });
  return worker;
}

function call(method, args, prettierPath, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    checkRequest(method, args);
    const message = checkMessage({ id: nextId, method, args, prettierPath });
    const worker = ensureChild();
    if (pending.size >= 8) throw budgetError("Concurrent requests");
    const id = nextId++;
    const abort = () => {
      if (!pending.delete(id)) return;
      cleanup();
      reject(signal.reason);
      worker.abandoned = true;
      worker.retireAbandoned();
    };
    const timer = setTimeout(
      () => worker.retire(new Error("Prettier request exceeded 30 seconds.")),
      30000,
    );
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    };
    pending.set(id, { resolve, reject, cleanup, worker, method });
    signal?.addEventListener("abort", abort, { once: true });
    try {
      worker.send(message, (error) => {
        if (error && pending.has(id)) worker.retire(error);
      });
    } catch (error) {
      worker.retire(error);
    }
  });
}

function getVersionSync(prettierPath) {
  try {
    if (prettierPath) {
      const pkgPath = path.join(path.dirname(prettierPath), "package.json");
      return JSON.parse(readBoundedFile(pkgPath, 1024 * 1024).text).version;
    }
    return require("prettier-bundled/package.json").version;
  } catch {
    return "unknown";
  }
}

function createPrettierService(prettierPath) {
  return {
    format: (source, options, signal) => call("format", [source, options], prettierPath, signal),
    formatWithCursor: (source, options) =>
      call("formatWithCursor", [source, options], prettierPath),
    resolveConfig: (filePath, signal) => call("resolveConfig", [filePath], prettierPath, signal),
    getFileInfo: (filePath, options, signal) =>
      call("getFileInfo", [filePath, options], prettierPath, signal),
    getSupportInfo: () => call("getSupportInfo", [], prettierPath),
    check: (source, options) => call("check", [source, options], prettierPath),
    clearConfigCache: () => {
      return call("clearConfigCache", [], prettierPath);
    },
    version: getVersionSync(prettierPath),
  };
}

function terminate() {
  child?.retire(new Error("Prettier worker terminated."));
}

module.exports = { createPrettierService, terminate };
