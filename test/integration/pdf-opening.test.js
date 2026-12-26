const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { Emitter } = require("lumine");
const fs = require("node:fs");
const path = require("path");

describe("typst-tools PDF opening notifications", () => {
  let mainModule, emitter, jobs, notification, sourcePath, pdfPath;

  beforeEach(async (t) => {
    const pack = await lumine.packages.activatePackage("typst-tools");
    mainModule = pack.mainModule;
    emitter = new Emitter();
    jobs = new Map();
    mainModule.build = {
      onDidFinishJob: (callback) => emitter.on("finish", callback),
      getJob: ({ filePath }) => jobs.get(filePath),
      associateArtifact: t.mock.fn(() => true),
    };

    sourcePath = path.resolve("document.typ");
    pdfPath = path.resolve("document.pdf");
    notification = { dismiss: t.mock.fn() };
    t.mock.method(
      lumine.notifications,
      "addInfo",
      (
        (value) => () =>
          value
      )(notification),
    );
    t.mock.method(lumine.notifications, "addWarning", () => {});
    t.mock.method(lumine.notifications, "addError", () => {});
    t.mock.method(mainModule, "_openPdfDirect", () => {});
  });

  afterEach(async () => {
    mainModule.clearPendingPdfOpens();
    await lumine.packages.deactivatePackage("typst-tools");
    emitter.dispose();
  });

  function finish(filePath, state, artifacts = [{ path: pdfPath, kind: "pdf" }]) {
    const job = { providerId: "typst-tools", filePath, state, artifacts };
    jobs.set(filePath, job);
    emitter.emit("finish", job);
  }

  it("keeps one wait and opens once after the matching build succeeds", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });

    mainModule.waitForBuildAndOpen(sourcePath);
    mainModule.waitForBuildAndOpen(sourcePath);
    assert.equal(lumine.notifications.addInfo.mock.callCount(), 1);

    finish(path.resolve("other.typ"), "passed");
    t.mock.timers.tick(100);
    assert.equal(notification.dismiss.mock.callCount(), 0);
    assert.equal(mainModule._openPdfDirect.mock.callCount(), 0);

    finish(sourcePath, "passed");
    t.mock.timers.tick(100);
    assert.ok(notification.dismiss.mock.callCount() > 0);
    assert.deepEqual(
      mainModule._openPdfDirect.mock.calls.map((call) => call.arguments),
      [[pdfPath, sourcePath]],
    );
    finish(sourcePath, "passed");
    t.mock.timers.tick(100);
    assert.equal(mainModule._openPdfDirect.mock.callCount(), 1);
    assert.ok(mainModule.pendingPdfOpens.size === 0);
  });

  it("uses the declared first output and latest presentation request without adding another wait", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });

    const outputPath = path.resolve("page-1.svg");
    const open = t.mock.fn();
    mainModule.waitForBuildAndOpen(sourcePath);
    mainModule.waitForBuildAndOpen(sourcePath, open);
    finish(sourcePath, "passed", [
      { path: outputPath, kind: "svg" },
      { path: path.resolve("page-2.svg"), kind: "svg" },
    ]);
    t.mock.timers.tick(100);

    assert.equal(lumine.notifications.addInfo.mock.callCount(), 1);
    assert.equal(mainModule._openPdfDirect.mock.callCount(), 0);
    assert.deepEqual(
      open.mock.calls.map((call) => call.arguments),
      [[outputPath, sourcePath]],
    );
  });

  it("waits for a newer automatic build without another open request", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });

    const outputPath = path.resolve("document.svg");
    mainModule.waitForBuildAndOpen(sourcePath);
    finish(sourcePath, "passed");
    jobs.set(sourcePath, { state: "running", reason: "save" });
    t.mock.timers.tick(100);

    assert.equal(mainModule._openPdfDirect.mock.callCount(), 0);
    assert.equal(mainModule.pendingPdfOpens.size, 1);

    finish(sourcePath, "passed", [{ path: outputPath, kind: "svg" }]);
    t.mock.timers.tick(100);
    assert.deepEqual(
      mainModule._openPdfDirect.mock.calls.map((call) => call.arguments),
      [[outputPath, sourcePath]],
    );
    assert.ok(mainModule.pendingPdfOpens.size === 0);
  });

  it("does not open stale output when a newer build fails during the open delay", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });

    mainModule.waitForBuildAndOpen(sourcePath);
    finish(sourcePath, "passed");
    finish(sourcePath, "failed");
    t.mock.timers.tick(100);

    assert.equal(mainModule._openPdfDirect.mock.callCount(), 0);
    assert.ok(mainModule.pendingPdfOpens.size === 0);
    assert.equal(lumine.notifications.addWarning.mock.callCount(), 0);
  });

  it("clears the wait when the successful execution has no published output", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });

    mainModule.waitForBuildAndOpen(sourcePath);
    finish(sourcePath, "passed", []);
    t.mock.timers.tick(100);
    assert.equal(mainModule._openPdfDirect.mock.callCount(), 0);
    assert.ok(mainModule.pendingPdfOpens.size === 0);
  });

  for (const reason of ["Compiler error", "Build interrupted by user"]) {
    it(`clears the wait without another warning after ${reason.toLowerCase()}`, (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });

      mainModule.waitForBuildAndOpen(sourcePath);
      finish(sourcePath, "failed");
      assert.ok(notification.dismiss.mock.callCount() > 0);
      assert.equal(lumine.notifications.addWarning.mock.callCount(), 0);
      assert.equal(lumine.notifications.addError.mock.callCount(), 0);
      assert.ok(mainModule.pendingPdfOpens.size === 0);

      finish(sourcePath, "passed");
      t.mock.timers.tick(100);
      assert.equal(mainModule._openPdfDirect.mock.callCount(), 0);
    });
  }

  it("dismisses pending waits when deactivated", async () => {
    mainModule.waitForBuildAndOpen(sourcePath);
    await lumine.packages.deactivatePackage("typst-tools");
    assert.ok(notification.dismiss.mock.callCount() > 0);
    assert.ok(mainModule.pendingPdfOpens.size === 0);
  });

  it("cancels a delayed open when deactivated after the build finishes", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });

    mainModule.waitForBuildAndOpen(sourcePath);
    finish(sourcePath, "passed");
    await lumine.packages.deactivatePackage("typst-tools");
    t.mock.timers.tick(100);
    assert.equal(mainModule._openPdfDirect.mock.callCount(), 0);
    assert.ok(mainModule.pendingPdfOpens.size === 0);
  });

  it("opens and splits using the last successful artifact after a format change", (t) => {
    const output = path.resolve("rendered", "page-1.svg");
    finish(sourcePath, "passed", [{ path: output, kind: "svg" }]);
    const oldFormat = lumine.config.get("typst-tools.outputFormat");
    lumine.config.set("typst-tools.outputFormat", "pdf");
    const exists = fs.existsSync;
    t.mock.method(fs, "existsSync", (file) => file === output || exists(file));
    const pane = lumine.workspace.getCenter().getActivePane();
    t.mock.method(
      mainModule,
      "documentContext",
      (
        (value) => () =>
          value
      )({
        context: { documentPane: pane },
        filePath: sourcePath,
        pdf: false,
      }),
    );
    try {
      mainModule.openPdf();
      mainModule.splitPdfSource();
      assert.deepEqual(
        mainModule._openPdfDirect.mock.calls.map((call) => call.arguments),
        [
          [output, sourcePath],
          [output, sourcePath, { split: "right", searchAllPanes: "window", pane }],
        ],
      );
    } finally {
      lumine.config.set("typst-tools.outputFormat", oldFormat);
    }
  });

  it("opens PDFs silently and keeps open errors", async (t) => {
    mainModule._openPdfDirect.mock.restore();
    const open = t.mock.method(
      lumine.workspace,
      "open",
      (
        (value) => () =>
          Promise.resolve(value)
      )({}),
    );
    await mainModule._openPdfDirect(pdfPath);
    assert.equal(lumine.notifications.addInfo.mock.callCount(), 0);

    open.mock.mockImplementation(
      (
        (error) => () =>
          Promise.reject(error)
      )(new Error("Cannot read PDF")),
    );
    await mainModule._openPdfDirect(pdfPath);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        lumine.notifications.addError.mock.calls,
        [
          "Failed to open output file",
          {
            detail: "Cannot read PDF",
            dismissable: true,
          },
        ],
      ),
    );
  });

  it("associates an explicit source before opening its PDF without requiring a previous job", async (t) => {
    const outputPath = path.resolve("published.pdf");
    mainModule._openPdfDirect.mock.restore();
    const open = t.mock.method(lumine.workspace, "open", () => {
      assert.deepEqual(
        mainModule.build.associateArtifact.mock.calls.map((call) => call.arguments),
        [[{ providerId: "typst-tools", filePath: sourcePath }, outputPath]],
      );
      return Promise.resolve({});
    });

    await mainModule._openPdfDirect(outputPath, sourcePath);

    assert.deepEqual(
      open.mock.calls.map((call) => call.arguments),
      [[outputPath, { searchAllPanes: true }]],
    );
  });
});
