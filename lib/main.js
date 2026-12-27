const { checkMessage, budgetError } = require("./message-budget");
const { createCollectionBudget } = require("./project-budget");
const path = require("path");
const { CompositeDisposable, Disposable, ProjectPathIndex, ServiceSelection } = require("lumine");
let executor, provider;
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
  lumine.commands.invalidateAvailability();
  if (owner.rebindingLinter) return;
  owner.rebindingLinter = true;
  try {
    while (serviceOwner === owner && !owner.subscriptions.disposed) {
      const record = currentRecord(owner, "linter");
      if (owner.linterRecord === record) break;
      owner.linterRecord = record;
      releaseLinter(owner);
      if (serviceOwner !== owner || owner.subscriptions.disposed) break;
      if (currentRecord(owner, "linter") !== record) continue;
      if (!record) continue;
      const registerIndie = record.service;
      const delegate = registerIndie({ name: "Prettier" });
      if (
        serviceOwner !== owner ||
        owner.subscriptions.disposed ||
        currentRecord(owner, "linter") !== record
      ) {
        delegate.dispose();
        continue;
      }
      owner.linter = delegate;
      require("./linter-interface").set(delegate);
    }
  } finally {
    owner.rebindingLinter = false;
  }
}

function releaseLinter(owner) {
  const delegate = owner?.linter;
  if (!delegate) return;
  owner.linter = null;
  const linterInterface = require("./linter-interface");
  if (linterInterface.get() === delegate) linterInterface.set(null);
  delegate.dispose();
}

// The first containing project owns an explicit selection. Checking a
// command only needs the snapshot, never a stat or a symlink lookup.
function selectedRoots() {
  return new ProjectPathIndex(lumine.project.getPaths(), { first: true });
}

function hasSelectedProject() {
  const paths = serviceOwner?.treeSelection.current?.getSelectionSnapshot?.().paths;
  if (!paths?.length) return false;
  const roots = selectedRoots();
  return paths.some((file) => file && roots.rootFor(file) != null);
}

const fileKey = (filePath) => {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};

function suspendTasks(filePath) {
  const key = fileKey(filePath);
  for (const [task, busy] of tasks) {
    if (!taskFiles.get(task)?.has(key)) continue;
    suspendedTasks.add(task);
    tasks.delete(task);
    busy?.dispose();
    task.terminate();
  }
}

function observeBuffer(owner, buffer, getEditor) {
  const state = { filePath: null, disabled: false };
  owner.buffers.add(state);
  const clear = (filePath) => {
    if (filePath && serviceOwner === owner) owner.linter?.setMessages(filePath, []);
  };
  const refresh = () => {
    // A rename can synchronously select another grammar. Both events describe
    // the same transition, shared by every split displaying the buffer.
    const filePath = buffer.getPath();
    const disabled = getEditor()?.getGrammar() === lumine.grammars.nullGrammar;
    const previous = state.filePath;
    if (previous === filePath && disabled === state.disabled) return;
    state.filePath = filePath;
    state.disabled = disabled;
    if (previous !== filePath || disabled) clear(previous);
    if (state.disabled && state.filePath && serviceOwner === owner) suspendTasks(state.filePath);
  };
  const observation = new CompositeDisposable(
    buffer.onDidChangeLanguageMode(refresh),
    buffer.onDidChangePath(refresh),
    new Disposable(() => {
      owner.buffers.delete(state);
      clear(state.filePath);
    }),
  );
  refresh();
  return observation;
}

function excludeDisabledFiles(projects, buffers) {
  const open = new Map();
  for (const { filePath, disabled } of buffers) {
    if (filePath) open.set(fileKey(filePath), !disabled);
  }
  const none = lumine.grammars.nullGrammar;
  const associated = lumine.config.get("core.customFileTypes")?.[none.scopeName];
  const eligible = (file) =>
    open.get(fileKey(file)) ??
    (!associated?.length || lumine.grammars.getGrammarScore(none, file, "") <= 0);
  for (const project of projects) project.files = project.files.filter(eligible);
}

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
    const { getLocalOrGlobalPrettierPath } = require("./get-prettier-path");
    const collectProjectFiles = require("./collect-project-files");
    const projects = new Array(projectItems.length);
    let next = 0;
    async function collect() {
      while (next < projectItems.length) {
        signal.throwIfAborted();
        const index = next++;
        const { projectPath, targetPaths } = projectItems[index];
        const prettierPath = await getLocalOrGlobalPrettierPath(
          path.join(projectPath, "__dummy__"),
          projectPath,
          lumine.config.get("prettier.useGlobalPrettier"),
        );
        signal.throwIfAborted();
        budget.add(prettierPath || "", false);
        const files = await collectProjectFiles(targetPaths || [projectPath], ignoreNodeModules, {
          budget,
          signal,
        });
        projects[index] = { projectPath, prettierPath: prettierPath || null, files };
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, projectItems.length) }, collect));
    return projects;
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
  // All project scans have settled. Use the same live buffer state for every root.
  excludeDisabledFiles(projects, serviceOwner.buffers);
  const targetCount = projects.reduce((count, project) => count + project.files.length, 0);
  if (!targetCount && label === "selected") return warnEmptySelection();

  let busyTitle = `prettier: Formatting ${targetCount} ${label}...`;
  const selection = serviceOwner.busySelection;
  const service = selection.current;
  let busyProvider = service?.create?.();
  const discard = () => {
    const handle = busyProvider;
    busyProvider = null;
    handle?.dispose();
  };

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
    if (selection.current !== service) discard();
    busyProvider?.add(busyTitle);
    if (selection.current !== service) discard();
    if (generation !== activationGeneration) return discard();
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

function warnEmptySelection() {
  lumine.notifications.addWarning("prettier: Format selected skipped", {
    detail: "Select one or more files or folders in the tree view first.",
    dismissable: true,
  });
}

async function runSelectedFormat() {
  const { treeSelection, treeRevision } = serviceOwner;
  const source = treeSelection.current;
  const signal = activationController.signal;
  const projectItems = await selectedRoots().group(source?.selectedPaths?.() ?? [], { signal });
  // The same service object can be published again while paths are being grouped.
  if (
    signal.aborted ||
    serviceOwner?.treeRevision !== treeRevision ||
    source !== treeSelection.current
  )
    return;
  if (!projectItems.length) return warnEmptySelection();
  return runFormatProjects(projectItems, "selected");
}

const runOperation = (callback) => {
  const generation = activationGeneration;
  return Promise.resolve()
    .then(() => {
      if (generation === activationGeneration) return callback();
    })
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
    const subscriptions = new CompositeDisposable();
    const owner = {
      subscriptions,
      services: {},
      busySelection: new ServiceSelection(),
      treeRevision: 0,
      treeSelection: new ServiceSelection({
        onDidChange() {
          owner.treeRevision++;
          lumine.commands.invalidateAvailability();
        },
      }),
      linterRecord: null,
      linter: null,
      buffers: new Set(),
      rebindingLinter: false,
    };
    subscriptions.add(owner.treeSelection, owner.busySelection);
    for (const kind of ["executor", "linter"]) {
      owner.services[kind] = { records: new Map(), edges: new Set() };
    }
    serviceOwner = owner;
    this.consumeCodeFormatExecutor = (service) => connectService(owner, "executor", service);
    this.consumeBusySignal = (service, delivery) => owner.busySelection.add(service, delivery);
    this.consumeTreeViewSelection = (service, delivery) =>
      serviceOwner === owner ? owner.treeSelection.add(service, delivery) : new Disposable();
    this.consumeLinterRegistry = (service) => connectService(owner, "linter", service);
    subscriptions.add(
      lumine.workspace.observeTextEditorBuffers((buffer, getEditor) =>
        observeBuffer(owner, buffer, getEditor),
      ),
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
          isAvailable: hasSelectedProject,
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
    serviceOwner = null;
    activationController = null;
    executor = null;
    provider = null;
    tasks.clear();
    controller?.abort();
    owner?.subscriptions.dispose();
    releaseLinter(owner);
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
