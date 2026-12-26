const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const childProcess = require("node:child_process");

describe("Typst compile command editor target", () => {
  let main, first, second, directory, temporary, files;
  beforeEach(async (t) => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      t.mock.method(lumine.shell, method, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    t.mock.method(lumine.clipboard, "write", () => {});
    t.mock.method(childProcess, "spawn", () => {
      throw new Error("No compiler process is permitted");
    });
    t.mock.method(childProcess, "execFileSync", () => {
      throw new Error("No executable lookup is permitted");
    });
    temporary = fs.realpathSync.native(os.tmpdir());
    directory = fs.realpathSync.native(fs.mkdtempSync(path.join(temporary, "typst-target-owned-")));
    files = ["first.typ", "second.typ"].map((name) => path.join(directory, name));
    for (const file of files) fs.writeFileSync(file, "original");
    globalThis.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("tasks");
    main = (await lumine.packages.activatePackage("typst-tools")).mainModule;
    t.mock.method(main, "runCompilation", () => true);
    first = await lumine.workspace.open(files[0]);
    second = await lumine.workspace.open(files[1], { split: "right" });
    first.setText("first accepted save");
    second.setText("second accepted save");
  });
  afterEach(async () => {
    if (lumine.packages.isPackageLoaded("typst-tools"))
      await lumine.packages.unloadPackage("typst-tools");
    first?.destroy();
    second?.destroy();
    lumine.project.setPaths([]);
    await lumine.fileWatchClient.settlePendingTeardown();
    if (
      path.dirname(fs.realpathSync.native(directory)) !== temporary ||
      !path.basename(directory).startsWith("typst-target-owned-")
    )
      throw Error("Unsafe Typst target fixture cleanup");
    for (const file of files) fs.unlinkSync(file);
    fs.rmdirSync(directory);
  });
  it("saves and submits the dispatch editor while another pane remains active", async () => {
    await lumine.commands.dispatch(first.element, "typst-tools:compile");
    assert.equal(lumine.workspace.getActiveTextEditor(), second);
    assert.equal(fs.readFileSync(files[0], "utf8"), "first accepted save");
    assert.equal(fs.readFileSync(files[1], "utf8"), "original");
    assert.deepEqual(
      main.runCompilation.mock.calls.map((call) => call.arguments),
      [[files[0]]],
    );
  });
  it("uses the active file for a workspace command", async () => {
    await lumine.commands.dispatch(lumine.workspace.getElement(), "typst-tools:compile");
    assert.equal(fs.readFileSync(files[0], "utf8"), "original");
    assert.equal(fs.readFileSync(files[1], "utf8"), "second accepted save");
    assert.deepEqual(
      main.runCompilation.mock.calls.map((call) => call.arguments),
      [[files[1]]],
    );
  });

  it("submits both documents even when the first document finishes saving last", async (t) => {
    const save = first.save.bind(first);
    let release;
    t.mock.method(first, "save", async () => {
      await new Promise((resolve) => (release = resolve));
      return save();
    });
    const earlier = main.compile({ context: { documentItem: first, embeddedEditor: first } });
    try {
      await main.compile({ context: { documentItem: second, embeddedEditor: second } });
    } finally {
      release();
      await earlier;
    }
    assert.deepEqual(
      main.runCompilation.mock.calls.map((call) => call.arguments),
      [[files[1]], [files[0]]],
    );
  });
  it("watches the dispatch editor instead of the active file", async () => {
    await lumine.commands.dispatch(first.element, "typst-tools:watch");
    assert.equal(main.isCompileOnSaveEnabledForFile(files[0]), true);
    assert.equal(main.isCompileOnSaveEnabledForFile(files[1]), false);
  });

  it("reports the saved target's compile-on-save policy and refreshes aliases after direct changes", (t) => {
    const state = (target) => lumine.commands.getCommandState("typst-tools:watch", { target });
    const invalidate = t.mock.method(lumine.commands, "invalidateAvailability");
    assert.deepEqual(state(first.element), { type: "checkbox", checked: false });
    assert.equal(main.setCompileOnSaveForFile(files[0], true), true);
    assert.ok(invalidate.mock.callCount() > 0);
    assert.equal(lumine.workspace.getActiveTextEditor(), second);
    assert.deepEqual(state(first.element), { type: "checkbox", checked: true });
    assert.deepEqual(state(second.element), { type: "checkbox", checked: false });

    invalidate.mock.resetCalls();
    main.clearCompileOnSaveFiles();
    assert.ok(invalidate.mock.callCount() > 0);
    assert.deepEqual(state(first.element), { type: "checkbox", checked: false });
    assert.equal(main.runCompilation.mock.callCount(), 0);
  });
  it("opens the output belonging to the dispatch editor", async (t) => {
    const outputs = files.map((file) => file.replace(/\.typ$/, ".pdf"));
    for (const output of outputs) fs.writeFileSync(output, "owned output placeholder");
    t.mock.method(main, "_openPdfDirect", async () => {});
    try {
      await lumine.commands.dispatch(first.element, "typst-tools:open-pdf");
      assert.deepEqual(
        main._openPdfDirect.mock.calls.map((call) => call.arguments),
        [[outputs[0], first.getPath()]],
      );
    } finally {
      for (const output of outputs) fs.unlinkSync(output);
    }
  });
  it("interrupts only the build belonging to the dispatch editor", async (t) => {
    t.mock.method(main, "isBuilding", () => true);
    const stop = t.mock.method(main.build, "stop", () => true);
    await lumine.commands.dispatch(first.element, "typst-tools:interrupt");
    assert.deepEqual(
      stop.mock.calls.map((call) => call.arguments),
      [[{ providerId: "typst-tools", filePath: files[0] }]],
    );
  });
});
