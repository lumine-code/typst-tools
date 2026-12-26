const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
describe("typst-tools command availability", () => {
  let main, editor;
  const can = (name) =>
    lumine.commands.canDispatch(lumine.workspace.getElement(), "typst-tools:" + name);
  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("tasks");
    main = (await lumine.packages.activatePackage("typst-tools")).mainModule;
  });
  afterEach(async () => {
    editor?.destroy();
    await lumine.packages.deactivatePackage("typst-tools");
  });
  it("keeps setup and view openers available in an empty workspace", () => {
    for (const name of [
      "compile",
      "interrupt",
      "interrupt-all",
      "watch",
      "clear-all-observed-files",
      "clean-linter",
    ])
      assert.equal(can(name), false);
    assert.equal(can("observed-files"), true);
    assert.equal(can("install-typst"), true);
  });
  it("uses only cached file and process metadata for document actions", async (t) => {
    editor = await lumine.workspace.open();
    assert.equal(can("compile"), false);
    editor.getBuffer().setPath(path.join(process.cwd(), "availability.typ"));
    const source = editor.getPath();
    const expensive = t.mock.method(main, "resolveTypstPath", () => {
      throw new Error("availability must stay passive");
    });
    const text = t.mock.method(editor, "getText");
    assert.equal(can("compile"), true);
    assert.equal(can("interrupt"), false);
    t.mock.method(main, "getJob", (file) => (file === source ? { state: "running" } : null));
    t.mock.method(
      main,
      "getJobs",
      (
        (value) => () =>
          value
      )([{ state: "running" }]),
    );
    assert.equal(can("compile"), false);
    assert.equal(can("interrupt"), true);
    assert.equal(can("interrupt-all"), true);
    assert.equal(can("watch"), true);
    assert.equal(expensive.mock.callCount(), 0);
    assert.equal(text.mock.callCount(), 0);
    assert.equal(main.observedFilesList, null);
    t.mock.method(
      main,
      "getCompileOnSaveFiles",
      (
        (value) => () =>
          value
      )([source]),
    );
    assert.equal(can("clear-all-observed-files"), true);
    editor.getBuffer().setPath(path.join(process.cwd(), "unrelated.txt"));
    assert.equal(can("compile"), false);
    assert.equal(can("interrupt"), false);
  });
  it("does not borrow another window's source for an explicitly empty context", async () => {
    editor = await lumine.workspace.open();
    editor.getBuffer().setPath(path.join(process.cwd(), "availability.typ"));
    assert.equal(
      main.isCommandAvailable({ target: lumine.workspace.getElement(), context: {} }, "compile"),
      false,
    );
  });
});
