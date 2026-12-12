const { Emitter } = require("lumine");
const fs = require("node:fs");
const path = require("path");

describe("typst-tools PDF opening notifications", () => {
  let mainModule, emitter, jobs, notification, sourcePath, pdfPath;

  beforeEach(async () => {
    const pack = await lumine.packages.activatePackage("typst-tools");
    mainModule = pack.mainModule;
    emitter = new Emitter();
    jobs = new Map();
    mainModule.build = {
      onDidFinishJob: (callback) => emitter.on("finish", callback),
      getJob: ({ filePath }) => jobs.get(filePath),
      associateArtifact: jasmine.createSpy("associateArtifact").and.returnValue(true),
    };

    sourcePath = path.resolve("document.typ");
    pdfPath = path.resolve("document.pdf");
    notification = { dismiss: jasmine.createSpy("dismiss") };
    spyOn(lumine.notifications, "addInfo").and.returnValue(notification);
    spyOn(lumine.notifications, "addWarning");
    spyOn(lumine.notifications, "addError");
    spyOn(mainModule, "_openPdfDirect");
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

  it("keeps one wait and opens once after the matching build succeeds", () => {
    mainModule.waitForBuildAndOpen(sourcePath);
    mainModule.waitForBuildAndOpen(sourcePath);
    expect(lumine.notifications.addInfo).toHaveBeenCalledTimes(1);

    finish(path.resolve("other.typ"), "passed");
    advanceClock(100);
    expect(notification.dismiss).not.toHaveBeenCalled();
    expect(mainModule._openPdfDirect).not.toHaveBeenCalled();

    finish(sourcePath, "passed");
    advanceClock(100);
    expect(notification.dismiss).toHaveBeenCalled();
    expect(mainModule._openPdfDirect).toHaveBeenCalledOnceWith(pdfPath, sourcePath);
    finish(sourcePath, "passed");
    advanceClock(100);
    expect(mainModule._openPdfDirect).toHaveBeenCalledTimes(1);
    expect(mainModule.pendingPdfOpens.size).toBe(0);
  });

  it("uses the declared first output and latest presentation request without adding another wait", () => {
    const outputPath = path.resolve("page-1.svg");
    const open = jasmine.createSpy("open in the result pane");
    mainModule.waitForBuildAndOpen(sourcePath);
    mainModule.waitForBuildAndOpen(sourcePath, open);
    finish(sourcePath, "passed", [
      { path: outputPath, kind: "svg" },
      { path: path.resolve("page-2.svg"), kind: "svg" },
    ]);
    advanceClock(100);

    expect(lumine.notifications.addInfo).toHaveBeenCalledTimes(1);
    expect(mainModule._openPdfDirect).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledOnceWith(outputPath, sourcePath);
  });

  it("waits for a newer automatic build without another open request", () => {
    const outputPath = path.resolve("document.svg");
    mainModule.waitForBuildAndOpen(sourcePath);
    finish(sourcePath, "passed");
    jobs.set(sourcePath, { state: "running", reason: "save" });
    advanceClock(100);

    expect(mainModule._openPdfDirect).not.toHaveBeenCalled();
    expect(mainModule.pendingPdfOpens.size).toBe(1);

    finish(sourcePath, "passed", [{ path: outputPath, kind: "svg" }]);
    advanceClock(100);
    expect(mainModule._openPdfDirect).toHaveBeenCalledOnceWith(outputPath, sourcePath);
    expect(mainModule.pendingPdfOpens.size).toBe(0);
  });

  it("does not open stale output when a newer build fails during the open delay", () => {
    mainModule.waitForBuildAndOpen(sourcePath);
    finish(sourcePath, "passed");
    finish(sourcePath, "failed");
    advanceClock(100);

    expect(mainModule._openPdfDirect).not.toHaveBeenCalled();
    expect(mainModule.pendingPdfOpens.size).toBe(0);
    expect(lumine.notifications.addWarning).not.toHaveBeenCalled();
  });

  it("clears the wait when the successful execution has no published output", () => {
    mainModule.waitForBuildAndOpen(sourcePath);
    finish(sourcePath, "passed", []);
    advanceClock(100);
    expect(mainModule._openPdfDirect).not.toHaveBeenCalled();
    expect(mainModule.pendingPdfOpens.size).toBe(0);
  });

  for (const reason of ["Compiler error", "Build interrupted by user"]) {
    it(`clears the wait without another warning after ${reason.toLowerCase()}`, () => {
      mainModule.waitForBuildAndOpen(sourcePath);
      finish(sourcePath, "failed");
      expect(notification.dismiss).toHaveBeenCalled();
      expect(lumine.notifications.addWarning).not.toHaveBeenCalled();
      expect(lumine.notifications.addError).not.toHaveBeenCalled();
      expect(mainModule.pendingPdfOpens.size).toBe(0);

      finish(sourcePath, "passed");
      advanceClock(100);
      expect(mainModule._openPdfDirect).not.toHaveBeenCalled();
    });
  }

  it("dismisses pending waits when deactivated", async () => {
    mainModule.waitForBuildAndOpen(sourcePath);
    await lumine.packages.deactivatePackage("typst-tools");
    expect(notification.dismiss).toHaveBeenCalled();
    expect(mainModule.pendingPdfOpens.size).toBe(0);
  });

  it("cancels a delayed open when deactivated after the build finishes", async () => {
    mainModule.waitForBuildAndOpen(sourcePath);
    finish(sourcePath, "passed");
    await lumine.packages.deactivatePackage("typst-tools");
    advanceClock(100);
    expect(mainModule._openPdfDirect).not.toHaveBeenCalled();
    expect(mainModule.pendingPdfOpens.size).toBe(0);
  });

  it("opens and splits using the last successful artifact after a format change", () => {
    const output = path.resolve("rendered", "page-1.svg");
    finish(sourcePath, "passed", [{ path: output, kind: "svg" }]);
    const oldFormat = lumine.config.get("typst-tools.outputFormat");
    lumine.config.set("typst-tools.outputFormat", "pdf");
    const exists = fs.existsSync;
    spyOn(fs, "existsSync").and.callFake((file) => file === output || exists(file));
    const pane = lumine.workspace.getCenter().getActivePane();
    spyOn(mainModule, "documentContext").and.returnValue({
      context: { documentPane: pane },
      filePath: sourcePath,
      pdf: false,
    });
    try {
      mainModule.openPdf();
      mainModule.splitPdfSource();
      expect(mainModule._openPdfDirect.calls.allArgs()).toEqual([
        [output, sourcePath],
        [output, sourcePath, { split: "right", searchAllPanes: "window", pane }],
      ]);
    } finally {
      lumine.config.set("typst-tools.outputFormat", oldFormat);
    }
  });

  it("opens PDFs silently and keeps open errors", async () => {
    mainModule._openPdfDirect.and.callThrough();
    const open = spyOn(lumine.workspace, "open").and.resolveTo({});
    await mainModule._openPdfDirect(pdfPath);
    expect(lumine.notifications.addInfo).not.toHaveBeenCalled();

    open.and.rejectWith(new Error("Cannot read PDF"));
    await mainModule._openPdfDirect(pdfPath);
    expect(lumine.notifications.addError).toHaveBeenCalledWith("Failed to open output file", {
      detail: "Cannot read PDF",
      dismissable: true,
    });
  });

  it("associates an explicit source before opening its PDF without requiring a previous job", async () => {
    const outputPath = path.resolve("published.pdf");
    mainModule._openPdfDirect.and.callThrough();
    const open = spyOn(lumine.workspace, "open").and.callFake(() => {
      expect(mainModule.build.associateArtifact).toHaveBeenCalledOnceWith(
        { providerId: "typst-tools", filePath: sourcePath },
        outputPath,
      );
      return Promise.resolve({});
    });

    await mainModule._openPdfDirect(outputPath, sourcePath);

    expect(open).toHaveBeenCalledOnceWith(outputPath, { searchAllPanes: true });
  });
});
