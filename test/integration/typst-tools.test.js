const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("path");
const fs = require("fs");
const os = require("os");

describe("typst-tools", () => {
  let workspaceElement, mainModule, tempDirs, editors;

  function makeTempDir() {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "typst-tools-spec-")));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(async () => {
    tempDirs = [];
    editors = [];
    workspaceElement = lumine.views.getView(lumine.workspace);
    globalThis.attachToDOM(workspaceElement);
    await lumine.packages.activatePackage("tasks");
    const pack = await lumine.packages.activatePackage("typst-tools");
    mainModule = pack.mainModule;
  });

  afterEach(async () => {
    mainModule.clearCompileOnSaveFiles();
    for (const editor of editors) editor.destroy();
    await lumine.packages.deactivatePackage("typst-tools");
    await lumine.fileWatchClient.settlePendingTeardown();
    for (const dir of tempDirs) {
      const relative = path.relative(fs.realpathSync(os.tmpdir()), dir);
      if (
        !relative ||
        relative.startsWith("..") ||
        path.isAbsolute(relative) ||
        !path.basename(dir).startsWith("typst-tools-spec-")
      ) {
        throw new Error("Unsafe Typst fixture cleanup");
      }
      await fs.promises.rm(dir, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
    }
  });

  describe("command registration", () => {
    it("keeps the observed-files picker lazy", () => {
      assert.equal(mainModule.observedFilesList, null);

      const list = mainModule.ensureObservedFilesList();
      assert.equal(list, mainModule.observedFilesList);
      assert.equal(mainModule.ensureObservedFilesList(), list);
    });

    it("recreates lazy UI after a deactivate/reactivate lifecycle", async (t) => {
      const firstList = mainModule.ensureObservedFilesList();
      t.mock.method(firstList, "destroy");

      await lumine.packages.deactivatePackage("typst-tools");
      assert.ok(firstList.destroy.mock.callCount() > 0);

      const pack = await lumine.packages.activatePackage("typst-tools");
      mainModule = pack.mainModule;
      assert.equal(mainModule.observedFilesList, null);
      assert.notEqual(mainModule.ensureObservedFilesList(), firstList);
    });

    it("registers the installer and observed-file commands on the workspace", () => {
      const commands = lumine.commands
        .findCommands({ target: workspaceElement })
        .map((command) => command.name);
      for (const name of [
        "typst-tools:install-typst",
        "typst-tools:observed-files",
        "typst-tools:clear-all-observed-files",
      ]) {
        assert.ok(commands.includes(name));
      }
    });

    it("registers the build commands on typst editors", async () => {
      const editor = await lumine.workspace.open();
      editors.push(editor);
      const editorElement = lumine.views.getView(editor);
      editorElement.dataset.grammar = "text typst";
      const commands = lumine.commands
        .findCommands({ target: editorElement })
        .map((command) => command.name);
      for (const name of [
        "typst-tools:compile",
        "typst-tools:watch",
        "typst-tools:open-pdf",
        "typst-tools:interrupt",
        "typst-tools:interrupt-all",
        "typst-tools:clean-linter",
        "typst-tools:list-fonts",
      ]) {
        assert.ok(commands.includes(name));
      }
    });
  });

  describe("PDF source compilation", () => {
    it("compiles an existing source without an open editor", async (t) => {
      const directory = makeTempDir();
      const typFile = path.join(directory, "document.typ");
      const pdfFile = path.join(directory, "document.pdf");
      fs.writeFileSync(typFile, "content");
      t.mock.method(
        lumine.workspace.getCenter(),
        "getActivePaneItem",
        (
          (value) => () =>
            value
        )({
          filePath: pdfFile,
        }),
      );
      t.mock.method(mainModule, "runCompilation", () => {});

      await mainModule.compile();

      assert.ok(
        mainModule.runCompilation.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [typFile]),
        ),
      );
    });

    it("recreates a removed Typst source before compiling it", async (t) => {
      const directory = makeTempDir();
      const typFile = path.join(directory, "document.typ");
      const pdfFile = path.join(directory, "document.pdf");
      t.mock.method(
        lumine.workspace.getCenter(),
        "getActivePaneItem",
        (
          (value) => () =>
            value
        )({
          filePath: pdfFile,
        }),
      );

      let finishSave;
      const editor = {
        getPath: () => typFile,
        getFileState: () => "removed",
        save: t.mock.fn(
          () =>
            new Promise((resolve) => {
              finishSave = () => {
                fs.writeFileSync(typFile, "content");
                resolve();
              };
            }),
        ),
      };
      t.mock.method(lumine.workspace, "getTextEditorsForPath", (file) =>
        file === typFile ? [editor] : [],
      );
      editor.isDestroyed = () => false;
      t.mock.method(mainModule, "runCompilation", () => {});

      const compiling = mainModule.compile();
      assert.ok(editor.save.mock.callCount() > 0);
      assert.equal(mainModule.runCompilation.mock.callCount(), 0);

      finishSave();
      await compiling;
      assert.ok(
        mainModule.runCompilation.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [typFile]),
        ),
      );
    });
  });

  describe("output parser", () => {
    let OutputParser, parser;

    beforeEach(() => {
      OutputParser = require(path.join(__dirname, "../..", "lib", "output-parser"));
      parser = new OutputParser();
    });

    it("parses an error with file, position and span", () => {
      const stderr = [
        "error: unknown variable: bad",
        "  ┌─ main.typ:3:5",
        "  │",
        "3 │     bad syntax",
        "  │     ^^^",
        "",
      ].join("\n");
      const mainFile = path.join(__dirname, "main.typ");
      const messages = parser.parse(stderr, mainFile);
      assert.equal(messages.length, 1);
      assert.equal(messages[0].severity, "error");
      assert.equal(messages[0].excerpt, "unknown variable: bad");
      assert.equal(messages[0].location.fullPath, mainFile);
      assert.deepEqual(messages[0].location.position.start, { row: 2, column: 4 });
      assert.deepEqual(messages[0].location.position.end, { row: 2, column: 7 });
    });

    it("parses warnings and multiple diagnostics", () => {
      const stderr = [
        "warning: unused import",
        "  ┌─ lib.typ:1:0",
        "  │",
        "1 │ #import calc",
        "  │ ^^^^^^^",
        "error: expected expression",
        "  ┌─ main.typ:10:2",
      ].join("\n");
      const messages = parser.parse(stderr, "/proj/main.typ");
      assert.equal(messages.length, 2);
      assert.equal(messages[0].severity, "warning");
      assert.equal(messages[1].severity, "error");
      assert.equal(messages[1].location.position.start.row, 9);
    });

    it("falls back to the main file when no location is present", () => {
      const messages = parser.parse("error: something exploded", "/proj/main.typ");
      assert.equal(messages.length, 1);
      assert.equal(messages[0].location.fullPath, "/proj/main.typ");
      assert.deepEqual(messages[0].location.position.start, { row: 0, column: 0 });
    });

    it("returns no messages for empty output", () => {
      assert.deepEqual(parser.parse("", "/proj/main.typ"), []);
      assert.deepEqual(parser.parse("   \n  ", "/proj/main.typ"), []);
    });

    it("computes statistics", () => {
      parser.parse("error: a\nwarning: b\nwarning: c", "/proj/main.typ");
      assert.deepEqual(parser.getStatistics(), { total: 3, errors: 1, warnings: 2 });
    });
  });

  describe("path helpers", () => {
    const { getOutputPath, getSourcePath } = require(path.join(__dirname, "../..", "lib", "utils"));

    it("maps .typ files to output paths", () => {
      assert.equal(getOutputPath("/proj/doc.typ"), "/proj/doc.pdf");
      assert.equal(getOutputPath("/proj/doc.typ", "svg"), "/proj/doc.svg");
    });

    it("maps output files back to .typ sources", () => {
      assert.equal(getSourcePath("/proj/doc.pdf"), "/proj/doc.typ");
      assert.equal(getSourcePath("/proj/doc.svg"), "/proj/doc.typ");
    });
  });

  describe("typst installer", () => {
    const installer = require(path.join(__dirname, "../..", "lib", "typst-installer"));

    it("maps the current platform to a release asset name", () => {
      const name = installer.getAssetName();
      assert.match(name, /^typst-(x86_64|aarch64)-.*(\.zip|\.tar\.xz)$/);
    });

    it("points the bundled binary inside the package bin directory", () => {
      const binPath = installer.getBinPath();
      assert.equal(binPath.startsWith(path.join(__dirname, "../..", "bin")), true);
    });
  });
});
