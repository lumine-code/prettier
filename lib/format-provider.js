const { SourceRequest, TextBuffer } = require("lumine");
const defaultGetPrettierInstance = require("./get-prettier-instance");
const { getProjectRootForFile } = require("./app-interface");
const { findCachedFromFilePath } = require("./general");
const isPrettierInPackageJson = require("./prettier-in-pkg");
const isFilePathEslintIgnored = require("./eslint-ignored");
const { INPUT_LIMIT, OUTPUT_LIMIT, checkText, budgetError } = require("./message-budget");

function createFormatProvider({
  getPrettierInstance = defaultGetPrettierInstance,
  onError = () => {},
  onSuccess = () => {},
} = {}) {
  // Eligibility and config resolution belong to a request, rather than a live
  // editor. The hub asks canFormat before invoking either formatting service.
  const contexts = new WeakMap();

  const current = (editor, request) => {
    if (request.signal?.aborted || !request.isCurrent()) return false;
    const owner = contexts.get(request);
    if (owner) return owner.editor === editor && owner.matches();
    return (
      !editor.isDestroyed() &&
      editor.getGrammar() !== lumine.grammars.nullGrammar &&
      editor.getPath() === request.path
    );
  };

  const getContext = (editor, request) => {
    if (!request || !request.path || !current(editor, request)) return Promise.resolve(null);
    const cached = contexts.get(request);
    if (cached) return cached.pending;

    // A cached engine/config must not escape to a different editor or a
    // renamed-and-restored document with the same spelling.
    const owner = { editor, matches: SourceRequest.capture(editor) };
    contexts.set(request, owner);
    owner.pending = (async () => {
      try {
        if ((request.textSource?.length ?? editor.getBuffer().getLength()) > INPUT_LIMIT)
          throw budgetError("Document");
        const setting = (name) =>
          lumine.config.get(`prettier.${name}`, { scope: editor.getRootScopeDescriptor() });
        const filePath = request.path;
        const projectRoot = getProjectRootForFile(filePath);
        if (setting("requireProjectDependency") && !isPrettierInPackageJson(filePath)) return null;
        if (setting("respectEslintignore") && isFilePathEslintIgnored(filePath, projectRoot))
          return null;

        const prettier = await getPrettierInstance(filePath);
        if (!current(editor, request)) return null;
        const fileInfo = await prettier.getFileInfo(
          filePath,
          {
            withNodeModules: !setting("ignoreNodeModules"),
            ignorePath: findCachedFromFilePath(filePath, ".prettierignore", projectRoot),
          },
          request.signal,
        );
        if (!current(editor, request) || !fileInfo?.inferredParser || fileInfo.ignored) return null;

        const config = await prettier.resolveConfig(filePath, request.signal);
        if (!current(editor, request) || (setting("requireConfig") && config == null)) return null;
        return { prettier, options: { ...config, filepath: filePath } };
      } catch (error) {
        if (!current(editor, request)) return null;
        onError(error, request);
        throw error;
      }
    })();
    return owner.pending;
  };

  const format = async (editor, request, context, text, rangeOptions = {}) => {
    if (!current(editor, request)) return null;
    try {
      const formatted = await context.prettier.format(
        checkText(text),
        { ...context.options, ...rangeOptions },
        request.signal,
      );
      if (!current(editor, request)) return null;
      if (typeof formatted !== "string") throw new TypeError("Prettier returned invalid text.");
      checkText(formatted, OUTPUT_LIMIT);
      return formatted;
    } catch (error) {
      if (!current(editor, request)) return null;
      onError(error, request);
      throw error;
    }
  };

  const result = (editor, request, source, text, fullText) => {
    if (!current(editor, request)) return null;
    if (text === source) {
      onSuccess(request);
      return [];
    }
    const edits = editor.getBuffer().getChangesToText(text);
    if (!current(editor, request)) return null;
    onSuccess(request);
    return fullText ? { text, edits, isCurrent: () => current(editor, request) } : edits;
  };

  const formatCodeRanges = async (editor, ranges, request) => {
    const context = await getContext(editor, request);
    if (!context || !current(editor, request)) return null;
    const source = request.text;
    let text = source;
    let draft, markers;
    try {
      for (let index = 0; index < ranges.length; index++) {
        const buffer = draft ?? editor.getBuffer();
        const range = markers ? markers[index].getRange() : ranges[index];
        const formatted = await format(editor, request, context, text, {
          rangeStart: buffer.characterIndexForPosition(range.start ?? range[0]),
          rangeEnd: buffer.characterIndexForPosition(range.end ?? range[1]),
        });
        if (formatted == null) return null;
        // Prettier can expand a selection to its enclosing statement. Only
        // changed intermediate results need a buffer to remap later ranges.
        if (index + 1 < ranges.length) {
          if (formatted === text) continue;
          if (formatted.length > INPUT_LIMIT) throw budgetError("Intermediate formatting source");
          if (!draft) {
            draft = new TextBuffer({ text });
            markers = ranges.map((range) => draft.markRange(range, { invalidate: "never" }));
          }
          draft.setTextViaDiff(formatted);
        }
        text = formatted;
      }
      return result(editor, request, source, text, ranges.length > 1);
    } finally {
      draft?.destroy();
    }
  };

  return {
    packageName: "prettier",
    priority: 1,

    async canFormat(editor, request) {
      return !!(await getContext(editor, request)) && current(editor, request);
    },

    async formatEntireFile(editor, request) {
      const context = await getContext(editor, request);
      if (!context || !current(editor, request)) return null;
      const source = request.text;
      const text = await format(editor, request, context, source);
      return text == null ? null : result(editor, request, source, text, true);
    },

    formatCodeRanges,

    formatCode(editor, range, request) {
      return formatCodeRanges(editor, request?.ranges?.length ? request.ranges : [range], request);
    },
  };
}

module.exports = { createFormatProvider };
