const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const manifest = require("../../package.json");

describe("Typst document commands with shared Tasks controls", () => {
  let main, directory, editor, sourcePath, pdfPath, pdfElement, pdfItem;

  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "typst-document-")));
    sourcePath = path.join(directory, "document.typ");
    pdfPath = path.join(directory, "document.pdf");
    await fs.writeFile(sourcePath, "source\n");
    await fs.writeFile(pdfPath, "owned path fixture\n");
    editor = await lumine.workspace.open(sourcePath);
    await lumine.packages.activatePackage("tasks");
    main = (await lumine.packages.activatePackage("typst-tools")).mainModule;
    t.mock.method(main, "runCompilation", () => true);
    pdfElement = document.createElement("div");
    pdfElement.tabIndex = -1;
    pdfItem = { filePath: pdfPath, getTitle: () => "PDF", getElement: () => pdfElement };
  });

  afterEach(async () => {
    await lumine.workspace.discardEditorWindows();
    await lumine.packages.deactivatePackage("typst-tools");
    editor?.destroy();
    const pane = lumine.workspace.getCenter().paneForItem(pdfItem);
    if (pane) await pane.destroyItem(pdfItem, true);
    await lumine.fileWatchClient.settlePendingTeardown();
    const resolved = await fs.realpath(directory);
    const relative = path.relative(await fs.realpath(os.tmpdir()), resolved);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
      throw new Error("Unsafe Typst document fixture cleanup");
    await fs.rm(resolved, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function showPdf() {
    lumine.workspace.getCenter().getActivePane().activateItem(pdfItem);
    pdfElement.focus();
  }

  it("delegates status presentation to Tasks without registering provider icons", () => {
    assert.equal(manifest.consumedServices["status-bar"], undefined);
    assert.equal(document.querySelector(".typst-tools-status"), null);
    assert.equal(document.querySelector(".typst-tools-observed-status"), null);
    assert.equal(main.consumeStatusBar, undefined);
  });

  it("compiles the focused PDF source even when its source editor is closed", async () => {
    showPdf();
    editor.destroy();
    await lumine.commands.dispatch(pdfElement, "typst-tools:compile");
    assert.deepEqual(
      main.runCompilation.mock.calls.map((call) => call.arguments),
      [[sourcePath]],
    );
  });

  it("uses a renamed PDF's verified source and does not fall back while resolution is pending", async (t) => {
    const actual = path.join(directory, "actual.typ");
    await fs.writeFile(actual, "Actual source\n");
    const target = t.mock.fn(() => null);
    pdfItem.getResolvedBuildTarget = target;
    main.build.associateArtifact({ providerId: "typst-tools", filePath: sourcePath }, pdfPath);
    await main.compile({ context: { documentItem: pdfItem, embeddedEditor: null } });
    assert.equal(main.runCompilation.mock.callCount(), 0);
    target.mock.mockImplementation(
      (
        (value) => () =>
          value
      )({ providerId: "latex-tools", filePath: actual }),
    );
    await main.compile({ context: { documentItem: pdfItem, embeddedEditor: null } });
    assert.equal(main.runCompilation.mock.callCount(), 0);
    target.mock.mockImplementation(
      (
        (value) => () =>
          value
      )({ providerId: "typst-tools", filePath: actual }),
    );
    await main.compile({ context: { documentItem: pdfItem, embeddedEditor: null } });
    assert.deepEqual(
      main.runCompilation.mock.calls.map((call) => call.arguments),
      [[actual]],
    );
  });

  it("honors the Tasks association for a PDF without a viewer binding", async () => {
    const actual = path.join(directory, "actual.typ");
    await fs.writeFile(actual, "Actual source\n");
    main.build.associateArtifact({ providerId: "typst-tools", filePath: actual }, pdfPath);
    await main.compile({ context: { documentItem: pdfItem, embeddedEditor: null } });
    assert.deepEqual(
      main.runCompilation.mock.calls.map((call) => call.arguments),
      [[actual]],
    );
  });

  it("uses the saved PDF context while another document is active", async () => {
    const other = await lumine.workspace.open(undefined, { split: "right" });
    try {
      await main.compile({ context: { documentItem: pdfItem, embeddedEditor: null } });
      assert.deepEqual(
        main.runCompilation.mock.calls.map((call) => call.arguments),
        [[sourcePath]],
      );
      assert.equal(lumine.workspace.getActiveTextEditor(), other);
    } finally {
      other.destroy();
    }
  });

  it("saves the renamed source through the PDF's own window without scanning the workspace", async (t) => {
    const workspace = lumine.workspace;
    const extra = await workspace.openEditorWindow({ show: false });
    const pane = extra.getEditorContainer().getActivePane();
    const copy = await workspace.open(sourcePath, { pane });
    assert.notEqual(copy, editor);
    assert.equal(copy.getBuffer(), editor.getBuffer());
    const renamed = path.join(directory, "renamed.typ");
    copy.getBuffer().setPath(renamed);
    const context = {
      documentPane: pane.splitRight({ activate: false }),
      documentItem: { filePath: renamed.replace(/\.typ$/, ".pdf") },
    };
    const scan = t.mock.method(workspace, "getTextEditors");
    const resolve = t.mock.method(require("node:fs").realpathSync, "native");
    assert.equal(main.editorForPath(renamed, context), copy);
    assert.equal(
      main.editorForPath(renamed, { documentPane: workspace.paneForItem(editor) }),
      editor,
    );
    assert.equal(scan.mock.callCount(), 0);
    assert.equal(resolve.mock.callCount(), 0);
    t.mock.method(editor, "save", async () => {});
    t.mock.method(copy, "getFileState", () => "modified");
    t.mock.method(copy, "save", async () => {});
    await main.compile({ context });
    assert.equal(copy.save.mock.callCount(), 1);
    assert.equal(editor.save.mock.callCount(), 0);
    assert.deepEqual(
      main.runCompilation.mock.calls.map((call) => call.arguments),
      [[renamed]],
    );
  });

  it("resolves a PDF source alias through the physical path index before considering other tabs", async (t) => {
    const actual = path.join(directory, "actual");
    const alias = path.join(directory, "alias");
    await fs.mkdir(actual);
    const file = path.join(actual, "document.typ");
    await fs.writeFile(file, "text");
    await fs.symlink(actual, alias, process.platform === "win32" ? "junction" : "dir");
    try {
      editor.getBuffer().setPath(file);
      const scan = t.mock.method(lumine.workspace, "getTextEditors");
      assert.equal(main.editorForPath(path.join(alias, "document.typ")), editor);
      assert.equal(scan.mock.callCount(), 0);
    } finally {
      await fs.unlink(alias);
    }
  });

  it("retires the original build if the PDF changes path while its source is saving", async (t) => {
    const saved = Promise.withResolvers();
    t.mock.method(editor, "getFileState", () => "modified");
    t.mock.method(
      editor,
      "save",
      (
        (value) => () =>
          value
      )(saved.promise),
    );
    const pending = main.compile({ context: { documentItem: pdfItem } });
    assert.equal(editor.save.mock.callCount(), 1);
    pdfItem.filePath = path.join(directory, "different.pdf");
    saved.resolve();
    await pending;
    assert.equal(main.runCompilation.mock.callCount(), 0);
  });

  it("toggles observation for the focused PDF source", async (t) => {
    showPdf();
    const observe = t.mock.method(main, "setCompileOnSaveForFile", () => true);
    await lumine.commands.dispatch(pdfElement, "typst-tools:watch");
    assert.deepEqual(
      observe.mock.calls.map((call) => call.arguments),
      [[sourcePath, true]],
    );
  });

  it("splits the source from a PDF into the invoking document pane", async (t) => {
    showPdf();
    const pane = lumine.workspace.getCenter().getActivePane();
    const open = t.mock.method(lumine.workspace, "open", async () => {});
    await lumine.commands.dispatch(pdfElement, "typst-tools:split-pdf-source");
    assert.deepEqual(
      open.mock.calls.map((call) => call.arguments),
      [
        [
          sourcePath,
          {
            split: "left",
            searchAllPanes: "window",
            pane,
          },
        ],
      ],
    );
  });

  it("splits the output from an editor into the invoking document pane", async (t) => {
    const pane = lumine.workspace.paneForItem(editor);
    const associate = t.mock.method(main.build, "associateArtifact", () => true);
    const open = t.mock.method(lumine.workspace, "open", () => {
      assert.deepEqual(
        associate.mock.calls.map((call) => call.arguments),
        [[{ providerId: "typst-tools", filePath: sourcePath }, pdfPath]],
      );
      return Promise.resolve();
    });
    await lumine.commands.dispatch(editor.getElement(), "typst-tools:split-pdf-source");
    assert.deepEqual(
      open.mock.calls.map((call) => call.arguments),
      [
        [
          pdfPath,
          {
            split: "right",
            searchAllPanes: "window",
            pane,
          },
        ],
      ],
    );
  });

  it("associates an existing PDF with its closed source without a previous build", async (t) => {
    editor.destroy();
    const associate = t.mock.method(main.build, "associateArtifact", () => true);
    const open = t.mock.method(lumine.workspace, "open", () => {
      assert.deepEqual(
        associate.mock.calls.map((call) => call.arguments),
        [[{ providerId: "typst-tools", filePath: sourcePath }, pdfPath]],
      );
      return Promise.resolve({});
    });
    assert.deepEqual(main.build.getJobs({ providerId: "typst-tools" }), []);

    main.openPdf({ context: { documentItem: pdfItem, embeddedEditor: null } });
    await open.mock.calls.at(-1).result;

    assert.deepEqual(
      open.mock.calls.map((call) => call.arguments),
      [[pdfPath, { searchAllPanes: true }]],
    );
  });

  it("stops and clears only the focused PDF's source build", async (t) => {
    showPdf();
    t.mock.method(main, "isBuilding", () => true);
    const stop = t.mock.method(main, "interruptFile", () => true);
    const clear = t.mock.method(main.build, "clearMessages", () => {});
    await lumine.commands.dispatch(pdfElement, "typst-tools:stop-and-clear-diagnostics");
    assert.deepEqual(
      stop.mock.calls.map((call) => call.arguments),
      [[sourcePath]],
    );
    assert.deepEqual(
      clear.mock.calls.map((call) => call.arguments),
      [[{ providerId: "typst-tools", filePath: sourcePath }]],
    );
  });

  it("uses the invoking document's embedded source editor", async () => {
    const element = document.createElement("div");
    const item = {
      getTitle: () => "Embedded source",
      getElement: () => element,
      getActiveEmbeddedTextEditor: () => editor,
    };
    const pane = lumine.workspace.getCenter().getActivePane();
    pane.activateItem(item);
    try {
      await lumine.commands.dispatch(element, "typst-tools:compile");
      assert.deepEqual(
        main.runCompilation.mock.calls.map((call) => call.arguments),
        [[sourcePath]],
      );
    } finally {
      pane.activateItem(editor);
      await pane.destroyItem(item, true);
    }
  });
});
