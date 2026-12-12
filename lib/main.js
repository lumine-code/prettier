const { checkMessage, budgetError } = require("./message-budget");
const { createCollectionBudget } = require("./project-budget");
const path = require("path");
const fs = require("fs");
const { CompositeDisposable, Disposable } = require("lumine");
let subscriptions, executor, provider, busySignal, treeView, linterRegistration;
let activationGeneration = 0;
let activationController;
let serviceOwner;
const tasks = new Map();
const taskFiles = new WeakMap();
const suspendedTasks = new WeakSet();

function currentRecord(owner, kind) {
  return [...owner.services[kind].edges].at(-1)?.record ?? null;
}

function connectService(owner, kind, service) {
  if (serviceOwner !== owner || owner.subscriptions.disposed) return new Disposable();
  const state = owner.services[kind];
  let record = state.records.get(service);
  if (!record) {
    record = { service, references: 0 };
    state.records.set(service, record);
  }
  record.references++;
  const edge = { record };
  state.edges.add(edge);
  const lease = new Disposable(() => {
    owner.subscriptions.remove(lease);
    state.edges.delete(edge);
    if (--record.references === 0) state.records.delete(service);
    if (serviceOwner === owner && !owner.subscriptions.disposed) refreshServices(owner);
  });
  owner.subscriptions.add(lease);
  try {
    refreshServices(owner);
  } catch (error) {
    lease.dispose();
    throw error;
  }
  return lease;
}

function refreshServices(owner) {
  if (serviceOwner !== owner || owner.subscriptions.disposed) return;
  executor = currentRecord(owner, "executor")?.service ?? null;
  busySignal = currentRecord(owner, "busy")?.service ?? null;
  treeView = currentRecord(owner, "tree")?.service ?? null;
  lumine.commands.invalidateAvailability();
  if (owner.rebindingLinter) return;
  owner.rebindingLinter = true;
  try {
    while (serviceOwner === owner && !owner.subscriptions.disposed) {
      const record = currentRecord(owner, "linter");
      if (owner.linterRecord === record) break;
      owner.linterRecord = record;
      const previous = owner.linterRegistration;
      owner.linterRegistration = null;
      if (linterRegistration === previous) linterRegistration = null;
      previous?.dispose();
      if (serviceOwner !== owner || owner.subscriptions.disposed) break;
      if (currentRecord(owner, "linter") !== record) continue;
      if (!record) continue;
      const registration = createLinterRegistration(record.service);
      if (
        serviceOwner !== owner ||
        owner.subscriptions.disposed ||
        currentRecord(owner, "linter") !== record
      ) {
        registration.dispose();
        continue;
      }
      require("./linter-interface").set(registration.delegate);
      owner.linterRegistration = linterRegistration = registration;
    }
  } finally {
    owner.rebindingLinter = false;
  }
}

function createLinterRegistration(registerIndie) {
  const linterInterface = require("./linter-interface");
  const linter = registerIndie({ name: "Prettier" });
  const registration = new CompositeDisposable(
    linter,
    new Disposable(() => {
      if (linterInterface.get() === linter) linterInterface.set(null);
      if (linterRegistration === registration) linterRegistration = null;
    }),
  );
  registration.delegate = linter;
  registration.add(
    lumine.workspace.observeTextEditors((editor) => {
      let filePath = editor.getPath();
      const clear = () => {
        if (filePath) linter.setMessages(filePath, []);
      };
      const editorSubscriptions = new CompositeDisposable(
        editor.onDidChangeGrammar(() => {
          if (editor.getGrammar?.() === lumine.grammars.nullGrammar) clear();
        }),
        editor.onDidChangePath(() => {
          clear();
          filePath = editor.getPath();
        }),
        editor.onDidDestroy(() => {
          clear();
          registration.remove(editorSubscriptions);
          editorSubscriptions.dispose();
        }),
      );
      registration.add(editorSubscriptions);
    }),
  );
  return registration;
}

const getProjectPathForPath = (filePath) =>
  lumine.project.getPaths().find((projectPath) => {
    const relativePath = path.relative(projectPath, filePath);
    return (
      relativePath === "" ||
      (relativePath !== ".." &&
        !relativePath.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relativePath))
    );
  });

const getSelectedProjects = () => {
  if (!treeView || typeof treeView.selectedPaths !== "function") return [];
  const { log } = require("./log");

  const selectedPaths = treeView
    .selectedPaths()
    .filter(Boolean)
    .filter((selectedPath, index, paths) => paths.indexOf(selectedPath) === index)
    .filter((selectedPath) => {
      try {
        return fs.existsSync(selectedPath);
      } catch {
        return false;
      }
    });

  const projectsByPath = new Map();
  for (const selectedPath of selectedPaths) {
    const projectPath = getProjectPathForPath(selectedPath);
    if (!projectPath) {
      log("Format selected skipped outside project:", selectedPath);
      continue;
    }

    if (!projectsByPath.has(projectPath)) {
      projectsByPath.set(projectPath, { projectPath, targetPaths: [] });
    }
    projectsByPath.get(projectPath).targetPaths.push(selectedPath);
    log("Format selected target:", selectedPath, "project:", projectPath);
  }

  return Array.from(projectsByPath.values());
};

const fileKey = (filePath) => {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};

const disabledFiles = (files) => {
  const open = new Map(
    lumine.workspace
      .getTextEditors()
      .filter((editor) => editor.getPath())
      .map((editor) => [fileKey(editor.getPath()), editor.getGrammar?.()]),
  );
  const disabled = new Set(
    [...open].filter(([, grammar]) => grammar === lumine.grammars.nullGrammar).map(([key]) => key),
  );
  const associated =
    lumine.config.get("core.customFileTypes")?.[lumine.grammars.nullGrammar.scopeName];
  if (associated?.length)
    for (const file of files)
      if (
        !open.has(fileKey(file)) &&
        lumine.grammars.getGrammarScore(lumine.grammars.nullGrammar, file, "") > 0
      )
        disabled.add(fileKey(file));
  return disabled;
};

const buildFormatProjects = async (projectItems, ignoreNodeModules) => {
  if (projectItems.length > 256) throw budgetError("Project count");
  const budget = createCollectionBudget();
  const activationSignal = activationController?.signal;
  const controller = new AbortController(),
    signal = controller.signal;
  const abort = () => controller.abort(activationSignal.reason);
  activationSignal?.addEventListener("abort", abort, { once: true });
  if (activationSignal?.aborted) abort();
  try {
    for (const { projectPath } of projectItems) budget.add(projectPath, false);
    return await Promise.all(
      projectItems.map(async ({ projectPath, targetPaths }) => {
        const { getLocalOrGlobalPrettierPath } = require("./get-prettier-path");
        const collectProjectFiles = require("./collect-project-files");
        const syntheticFilePath = path.join(projectPath, "__dummy__");
        const prettierPath = await getLocalOrGlobalPrettierPath(
          syntheticFilePath,
          projectPath,
          lumine.config.get("prettier.useGlobalPrettier"),
        );
        budget.add(prettierPath || "", false);
        const files = await collectProjectFiles(targetPaths || [projectPath], ignoreNodeModules, {
          budget,
          signal,
        });
        const disabled = disabledFiles(files);
        return {
          projectPath,
          prettierPath: prettierPath || null,
          files: files.filter((filePath) => !disabled.has(fileKey(filePath))),
        };
      }),
    );
  } catch (error) {
    controller.abort(error);
    throw error;
  } finally {
    activationSignal?.removeEventListener("abort", abort);
  }
};

const runFormatProjects = async (projectItems, label) => {
  if (!projectItems.length) {
    lumine.notifications.addInfo("prettier: No open projects.");
    return;
  }

  const generation = activationGeneration;
  const { Task } = require("lumine");
  const { shouldIgnoreNodeModules } = require("./app-interface");
  const ignoreNodeModules = shouldIgnoreNodeModules();
  const projects = await buildFormatProjects(projectItems, ignoreNodeModules);
  if (generation !== activationGeneration) return;
  const targetCount = projects.reduce((count, project) => count + project.files.length, 0);

  let busyTitle = `prettier: Formatting ${targetCount} ${label}...`;
  const busyProvider =
    busySignal && typeof busySignal.create === "function" ? busySignal.create() : null;
  busyProvider?.add(busyTitle);

  let receivedResults = false;
  const taskPath = path.join(__dirname, "format-project-task.js");
  let task;
  const failTask = () => {
    if (receivedResults || (task && suspendedTasks.has(task))) return;
    receivedResults = true;
    tasks.delete(task);
    busyProvider?.dispose();
    if (generation === activationGeneration)
      lumine.notifications.addWarning(`prettier: Format ${label} failed`, {
        dismissable: true,
        detail: "The format task finished without returning results.",
      });
  };
  try {
    checkMessage({ event: "start", args: [projects, ignoreNodeModules] });
    task = Task.once(taskPath, projects, ignoreNodeModules, failTask);
  } catch (error) {
    busyProvider?.dispose();
    throw error;
  }
  task.childProcess?.once("exit", failTask);
  task.childProcess?.once("error", failTask);
  tasks.set(task, busyProvider);
  taskFiles.set(task, new Set(projects.flatMap((project) => project.files.map(fileKey))));
  const shouldUpdateProgressTitle = ({ current, total }) => {
    const isFirst = current === 1;
    const isLast = current === total;
    return isFirst || isLast;
  };

  task.on("prettier:format-progress", ({ projectPath, current, total }) => {
    if (generation !== activationGeneration || suspendedTasks.has(task)) return;
    if (busyProvider && shouldUpdateProgressTitle({ current, total })) {
      const action = current === total ? "Finished" : "Formatting";
      const nextTitle = `prettier: ${action} ${path.basename(projectPath)} (${total})`;
      busyProvider.changeTitle(nextTitle, busyTitle);
      busyTitle = nextTitle;
    }
  });

  task.on("prettier:format-done", ({ totalFormatted, totalErrored, errors, omittedErrors = 0 }) => {
    tasks.delete(task);
    if (generation !== activationGeneration || suspendedTasks.has(task)) return;
    receivedResults = true;
    busyProvider?.dispose();

    const summary = `Formatted ${totalFormatted} file(s), errors: ${totalErrored}`;
    if (totalErrored > 0) {
      const errorDetail = errors
        .slice(0, 20)
        .map((e) => `  ${e.filePath}: ${e.message}${e.truncated ? " [excerpt]" : ""}`)
        .join("\n");
      lumine.notifications.addWarning(`prettier: ${summary}`, {
        dismissable: true,
        detailCollapsed: totalErrored > 1,
        detail:
          errorDetail +
          (errors.length > 20 || omittedErrors > 0
            ? `\n  ... and ${Math.max(0, errors.length - 20) + omittedErrors} more errors`
            : ""),
      });
    } else {
      lumine.notifications.addSuccess(`prettier: ${summary}`, {
        dismissable: true,
      });
    }
  });
};

const runSelectedFormat = () => {
  const projectItems = getSelectedProjects();
  if (!projectItems.length) {
    lumine.notifications.addWarning("prettier: Format selected skipped", {
      detail: "Select one or more files or folders in the tree view first.",
      dismissable: true,
    });
    return Promise.resolve();
  }

  require("./log").log(
    "Format selected selections:",
    projectItems.flatMap((projectItem) => projectItem.targetPaths),
  );
  return runFormatProjects(projectItems, "selected");
};

const runOperation = (callback) => {
  const generation = activationGeneration;
  return Promise.resolve()
    .then(callback)
    .catch((error) => {
      if (generation === activationGeneration) reportFailure(error);
    });
};

const reportFailure = (error) => {
  if (error.name === "AbortError") return;
  lumine.notifications.addError("prettier: Formatting failed", {
    detail: error.message,
    dismissable: true,
  });
};

module.exports = {
  activate() {
    activationGeneration++;
    activationController = new AbortController();
    subscriptions = new CompositeDisposable();
    const owner = {
      subscriptions,
      services: {},
      linterRecord: null,
      linterRegistration: null,
      rebindingLinter: false,
    };
    for (const kind of ["executor", "busy", "tree", "linter"]) {
      owner.services[kind] = { records: new Map(), edges: new Set() };
    }
    serviceOwner = owner;
    this.consumeCodeFormatExecutor = (service) => connectService(owner, "executor", service);
    this.consumeBusySignal = (service) => connectService(owner, "busy", service);
    this.consumeTreeViewSelection = (service) => connectService(owner, "tree", service);
    this.consumeLinterRegistry = (service) => connectService(owner, "linter", service);
    subscriptions.add(
      lumine.workspace.observeTextEditors((editor) => {
        const suspendTasks = () => {
          if (editor.getGrammar?.() !== lumine.grammars.nullGrammar || !editor.getPath()) return;
          const key = fileKey(editor.getPath());
          for (const [task, busy] of tasks) {
            if (!taskFiles.get(task)?.has(key)) continue;
            suspendedTasks.add(task);
            tasks.delete(task);
            busy?.dispose();
            task.terminate();
          }
        };
        const local = new CompositeDisposable(
          editor.onDidChangeGrammar(suspendTasks),
          editor.onDidDestroy(() => {
            subscriptions.remove(local);
            local.dispose();
          }),
        );
        subscriptions.add(local);
        suspendTasks();
      }),
      lumine.commands.add("lumine-text-editor:not([mini]):not([readonly])", {
        "prettier:format": {
          description: "Format the active file or selections using Prettier.",
          isAvailable: (event) => {
            const editor = lumine.workspace.getTextEditorForElement(event.target, {
              includeMini: false,
            });
            return Boolean(
              executor &&
              editor?.getPath() &&
              editor.getGrammar?.() !== lumine.grammars.nullGrammar,
            );
          },
          didDispatch: async (event) => {
            const editor = lumine.workspace.getTextEditorForElement(event?.target, {
              includeMini: false,
            });
            if (!editor) return;
            if (editor.getGrammar?.() === lumine.grammars.nullGrammar) return;
            if (!executor) {
              lumine.notifications.addWarning("prettier: Enable code-format to format an editor.");
              return;
            }
            try {
              if (
                (await executor.formatEditor(editor, {
                  provider: "prettier",
                  reason: "manual",
                })) === false
              ) {
                lumine.notifications.addWarning("prettier: No formatter available for this file.");
              }
            } catch (error) {
              reportFailure(error);
            }
          },
        },
      }),
      lumine.commands.add(".tree-view", {
        "prettier:format-selected": {
          description: "Format only the selected project files and folders.",
          isAvailable: () =>
            Boolean(
              treeView
                ?.getSelectionSnapshot?.()
                .paths.some((filePath) => getProjectPathForPath(filePath)),
            ),
          didDispatch: () => runOperation(runSelectedFormat),
        },
      }),
      lumine.commands.add("lumine-workspace", {
        "prettier:format-projects": {
          description: "Format every supported file in the project folders.",
          isAvailable: () => lumine.project.getPaths().length > 0,
          didDispatch: () =>
            runOperation(() =>
              runFormatProjects(
                lumine.project.getPaths().map((projectPath) => ({ projectPath })),
                "projects",
              ),
            ),
        },
        "prettier:show-diagnostics": {
          description: "Report which Prettier and config this file resolves to.",
          isAvailable: (event) => Boolean(event.context?.embeddedEditor?.getPath()),
          didDispatch: (event) =>
            require("./display-debug-info")({
              signal: activationController.signal,
              editor: event.context?.embeddedEditor ?? null,
            }),
        },
      }),
    );
  },
  deactivate() {
    activationGeneration++;
    const owner = serviceOwner;
    const controller = activationController;
    const retiringTasks = [...tasks];
    const retiringLinter = owner?.linterRegistration;
    serviceOwner = null;
    subscriptions = null;
    activationController = null;
    executor = busySignal = treeView = null;
    provider = null;
    tasks.clear();
    if (linterRegistration === retiringLinter) linterRegistration = null;
    const linterInterface = require("./linter-interface");
    if (linterInterface.get() === retiringLinter?.delegate) linterInterface.set(null);
    controller?.abort();
    owner?.subscriptions.dispose();
    retiringLinter?.dispose();
    for (const [task, busyProvider] of retiringTasks) {
      task.terminate();
      busyProvider?.dispose();
    }
    if (!serviceOwner) require("./prettier-service").terminate();
  },
  provideCodeFormatFile() {
    return this.formatProvider();
  },
  provideCodeFormatRange() {
    return this.formatProvider();
  },
  formatProvider() {
    if (!provider) {
      const generation = activationGeneration;
      let implementation;
      const ensureImplementation = () => {
        if (generation !== activationGeneration) return null;
        implementation ||= require("./format-provider").createFormatProvider({
          onError: require("./linter-interface").report,
          onSuccess: require("./linter-interface").clear,
        });
        return implementation;
      };
      // Publishing a formatter must not load its project/config resolvers or
      // worker proxy. Both services share this facade and the first request
      // creates the implementation once for this activation generation.
      provider = {
        packageName: "prettier",
        priority: 1,
        async canFormat(editor, request) {
          return ensureImplementation()?.canFormat(editor, request) ?? false;
        },
        async formatEntireFile(editor, request) {
          return ensureImplementation()?.formatEntireFile(editor, request) ?? null;
        },
        async formatCode(editor, range, request) {
          return ensureImplementation()?.formatCode(editor, range, request) ?? null;
        },
        async formatCodeRanges(editor, ranges, request) {
          return ensureImplementation()?.formatCodeRanges(editor, ranges, request) ?? null;
        },
      };
    }
    return provider;
  },
  provideBackgroundTips() {
    return {
      packageName: "prettier",
      tips: [
        "You can format the current file with Prettier using {{ 'prettier:format' | keystroke }}",
      ],
    };
  },
  consumeCodeFormatExecutor() {
    return new Disposable();
  },
  consumeBusySignal() {
    return new Disposable();
  },
  consumeTreeViewSelection() {
    return new Disposable();
  },
  consumeLinterRegistry() {
    return new Disposable();
  },
};
