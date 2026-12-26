const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { Emitter } = require("lumine");

describe("Typst compilation through Tasks", () => {
  let main, service, directory, source, imported, editor, children, spawn, leases, diagnosticsHub;

  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    children = [];
    leases = [];
    const nativeSpawn = childProcess.spawn;
    spawn = t.mock.method(childProcess, "spawn", (command, ...args) => {
      if (command !== "typst") return nativeSpawn.call(childProcess, command, ...args);
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = t.mock.fn(() => {
        queueMicrotask(() => child.emit("close", null, "SIGTERM"));
      });
      children.push(child);
      return child;
    });
    t.mock.method(childProcess, "execFileSync", () => {
      throw new Error("Uncontrolled executable lookup");
    });
    const linter = (await lumine.packages.activatePackage("linter")).mainModule;
    leases.push(
      linter.consumeLinterUI({
        name: "Typst Tasks integration",
        attach(value) {
          diagnosticsHub = value;
        },
      }),
    );
    const build = await lumine.packages.activatePackage("tasks");
    service = build.mainModule.provideTasks();
    main = (await lumine.packages.activatePackage("typst-tools")).mainModule;
    assert.equal(main.build, service);
    t.mock.method(
      main,
      "resolveTypstPath",
      (
        (value) => () =>
          value
      )({ exePath: "typst", extraArgs: [] }),
    );
    directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "typst-build-")));
    source = path.join(directory, "main.typ");
    imported = path.join(directory, "imported.typ");
    for (const file of [source, imported]) fs.writeFileSync(file, "First\nSecond\nLocated error\n");
    editor = await lumine.workspace.open(source);
  });

  afterEach(async () => {
    for (const lease of leases) lease.dispose();
    await lumine.packages.deactivatePackage("typst-tools");
    await lumine.packages.deactivatePackage("tasks");
    editor?.destroy();
    for (const child of children) {
      child.stdout.destroy();
      child.stderr.destroy();
    }
    await lumine.fileWatchClient.settlePendingTeardown();
    for (const key of ["fontPaths", "outputFormat", "additionalArgs"])
      lumine.config.unset(`typst-tools.${key}`);
    if (!directory) return;
    const resolved = fs.realpathSync.native(directory);
    const relative = path.relative(fs.realpathSync.native(os.tmpdir()), resolved);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
      throw new Error("Unsafe Typst build fixture cleanup");
    await fs.promises.rm(resolved, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  });

  async function started(filePath = source) {
    const job = main.runCompilation(filePath);
    assert.ok(job);
    await conditionPromise(() => job.state === "running", "Typst compiler process");
    return job;
  }

  async function finish(job, stderr = "", code = 0) {
    const child = children[service.getJobs({ providerId: "typst-tools" }).indexOf(job)];
    if (stderr) child.stderr.write(stderr);
    child.emit("close", code, null);
    await job.completion;
    return job;
  }

  function sourceObservationHints(t) {
    const changes = [];
    const invalidations = [];
    const nativeWatch = lumine.fileWatchClient.watchFile.bind(lumine.fileWatchClient);
    t.mock.method(lumine.fileWatchClient, "watchFile", (filePath) => {
      const handle = nativeWatch(filePath);
      if (filePath !== source) return handle;
      return {
        ready: handle.ready,
        closed: handle.closed,
        dispose: () => handle.dispose(),
        onDidChange(callback) {
          changes.push(callback);
          return handle.onDidChange(callback);
        },
        onDidInvalidate(callback) {
          invalidations.push(callback);
          return handle.onDidInvalidate(callback);
        },
        onDidError: (callback) => handle.onDidError(callback),
      };
    });
    return () => {
      for (const callback of changes) callback([{ action: "updated", path: source }]);
      for (const callback of invalidations)
        callback({ path: source, reason: "recovery", generation: 2 });
    };
  }

  async function observeSource(observationMode) {
    editor.destroy();
    assert.equal(main.setCompileOnSaveForFile(source, true), true);
    if (observationMode) {
      assert.equal(
        service.setObserved({ providerId: "typst-tools", filePath: source, observationMode }, true),
        true,
      );
    }
    const manager = (await lumine.packages.activatePackage("tasks")).mainModule.manager;
    const entry = [...manager.observed.values()].find(
      (candidate) => candidate.providerId === "typst-tools" && candidate.filePath === source,
    );
    assert.equal(await entry.observation.ready, true);
    return entry.observation;
  }

  it("builds a standalone source with compiler settings and declared output", async () => {
    lumine.config.set("typst-tools.fontPaths", [path.join(directory, "Fonts")]);
    lumine.config.set("typst-tools.outputFormat", "svg");
    lumine.config.set("typst-tools.additionalArgs", ["--root", directory]);
    main.resolveTypstPath.mock.mockImplementation(
      (
        (value) => () =>
          value
      )({ exePath: "typst", extraArgs: ["--owned"] }),
    );
    const job = await started();
    const compilerCall = spawn.mock.calls.filter((call) => call.arguments[0] === "typst").at(-1);
    assert.deepEqual(compilerCall.arguments.slice(0, 2), [
      "typst",
      [
        "--owned",
        "compile",
        `--font-path=${path.join(directory, "Fonts")}`,
        "--format",
        "svg",
        `--root=${directory}`,
        "--",
        "main.typ",
        "main-{0p}.svg",
      ],
    ]);
    assert.equal(compilerCall.arguments[2].cwd, directory);
    assert.deepEqual(job.artifacts, []);
    assert.equal(main.isBuilding(source), true);
    for (const page of [1, 2])
      fs.writeFileSync(path.join(directory, `main-${page}.svg`), "<svg/>\n");
    await finish(job);
    assert.equal(job.state, "passed");
    assert.deepEqual(
      job.artifacts,
      [1, 2].map((page) => ({
        path: path.join(directory, `main-${page}.svg`),
        kind: "svg",
        sourcePath: source,
      })),
    );
    assert.equal(main.isBuilding(source), false);
  });

  for (const [code, state] of [
    [0, "passed"],
    [1, "failed"],
  ]) {
    it(`keeps ${state} command compilation in the background`, async (t) => {
      const build = (await lumine.packages.activatePackage("tasks")).mainModule;
      const ensurePanel = t.mock.method(build, "ensurePanel");
      assert.equal(build.panel, null);
      assert.equal(build.isTasksPanelVisible(), false);
      assert.equal(lumine.commands.canDispatch(editor.getElement(), "typst-tools:compile"), true);

      await lumine.commands.dispatch(editor.getElement(), "typst-tools:compile");
      const job = service.getJob({ providerId: "typst-tools", filePath: source });
      assert.ok(job);
      await conditionPromise(() => job.state === "running", "background Typst compilation");
      assert.equal(ensurePanel.mock.callCount(), 0);
      children[0].stdout.write("command compilation output\n");
      await finish(job, code ? "error: unknown variable\n  ┌─ main.typ:3:5\n  │ ^^^\n" : "", code);

      assert.equal(job.state, state);
      assert.equal(job.stdout, "command compilation output\n");
      assert.ok(service.getJobs({ providerId: "typst-tools" }).includes(job));
      assert.equal(ensurePanel.mock.callCount(), 0);
      assert.equal(build.panel, null);
      assert.equal(build.isTasksPanelVisible(), false);
      assert.equal(build.statusNewIndicator.hidden, false);
      assert.equal(build.statusElement.dataset.new, "1");
      assert.equal(build.statusElement.dataset.state, state);
    });
  }

  it("saves a modified document when compilation is requested directly through Tasks", async () => {
    editor.setText("Current Typst source\n");
    const job = service.run({ providerId: "typst-tools", filePath: source, reason: "manual" });
    await conditionPromise(() => job.state === "running", "saved Typst compiler request");
    assert.equal(fs.readFileSync(source, "utf8"), "Current Typst source\n");
    assert.equal(editor.getFileState(), "unmodified");
    await finish(job);
    assert.equal(job.state, "passed");
  });

  it("opens the successful execution's actual PDF independently of the active document and format", async (t) => {
    const output = path.join(directory, "rendered output", "wynik ą.pdf");
    fs.mkdirSync(path.dirname(output));
    const nativePrepare = main.prepareBuild.bind(main);
    t.mock.method(main, "prepareBuild", async (filePath, ...args) => ({
      ...(await nativePrepare(filePath, ...args)),
      outputPath: output,
      outputTemplate: output,
      exclusiveOutput: output,
      artifacts: [{ path: output, kind: "pdf", sourcePath: filePath }],
    }));
    const job = await started();
    fs.writeFileSync(output, "%PDF-1.7\nCompiled document\n");
    await finish(job);
    assert.deepEqual(service.getActions(job), [
      {
        id: "open-pdf",
        label: "Open PDF",
        description: "Open this execution's compiled PDF.",
      },
    ]);
    await lumine.workspace.open(imported);
    lumine.config.set("typst-tools.outputFormat", "svg");
    const open = t.mock.method(
      lumine.workspace,
      "open",
      (
        (value) => () =>
          Promise.resolve(value)
      )({}),
    );
    const associate = t.mock.method(service, "associateArtifact");
    assert.equal(await service.runAction(job, "open-pdf"), true);
    assert.equal(open.mock.callCount(), 1);
    const [openedPath, options] = open.mock.calls.at(-1).arguments;
    assert.equal(openedPath, output);
    assert.equal(options.searchAllPanes, true);
    assert.equal(options.signal.aborted, false);
    assert.equal(typeof options.signal.addEventListener, "function");
    assert.deepEqual(
      associate.mock.calls.map((call) => call.arguments),
      [[{ providerId: "typst-tools", filePath: source }, output]],
    );
  });

  it("offers Open PDF after new output and keeps action metadata queries free of filesystem I/O", async (t) => {
    const job = await started();
    fs.writeFileSync(source.replace(/\.typ$/, ".pdf"), "%PDF-1.7\nNew output\n");
    await finish(job);
    const stat = t.mock.method(fs.promises, "stat", () => {
      throw new Error("Metadata queries must not read files");
    });
    const exists = t.mock.method(fs, "existsSync", () => {
      throw new Error("Metadata queries must not read files");
    });
    assert.deepEqual(
      service.getActions(job).map((action) => action.id),
      ["open-pdf"],
    );
    assert.equal(service.getActions(job)[0].run, undefined);
    assert.equal(stat.mock.callCount(), 0);
    assert.equal(exists.mock.callCount(), 0);
    stat.mock.restore();
    exists.mock.restore();
  });

  it("does not publish an unchanged old PDF when arguments select SVG", async () => {
    const pdf = source.replace(/\.typ$/, ".pdf");
    fs.writeFileSync(pdf, "%PDF-1.7\nExisting output\n");
    lumine.config.set("typst-tools.additionalArgs", ["--format=svg"]);
    const job = await started();
    fs.writeFileSync(path.join(directory, "main-1.svg"), "<svg/>\n");
    await finish(job);
    assert.deepEqual(job.artifacts, [
      { path: source.replace(/\.typ$/, ".svg"), kind: "svg", sourcePath: source },
    ]);
    assert.equal(fs.readFileSync(pdf, "utf8"), "%PDF-1.7\nExisting output\n");
    assert.deepEqual(service.getActions(job), []);
  });

  for (const argument of ["alternate.typ", "--", "--deps", "--make-deps", "--timings"]) {
    it(`rejects ${argument} in additional arguments before starting the compiler`, async () => {
      const input = fs.readFileSync(source);
      lumine.config.set("typst-tools.additionalArgs", [argument]);
      const job = main.runCompilation(source);
      await job.completion;
      assert.equal(job.state, "failed");
      assert.deepEqual(children, []);
      assert.deepEqual(fs.readFileSync(source), input);
    });
  }

  for (const unavailable of ["missing", "empty", "directory"])
    it(`omits Open PDF when the declared output is ${unavailable}`, async () => {
      const output = source.replace(/\.typ$/, ".pdf");
      if (unavailable === "empty") fs.writeFileSync(output, "");
      if (unavailable === "directory") fs.mkdirSync(output);
      const job = await started();
      await finish(job);
      assert.equal(job.state, "passed");
      assert.deepEqual(service.getActions(job), []);
    });

  it("does not offer an old PDF for failed, cancelled or non-PDF executions", async () => {
    fs.writeFileSync(source.replace(/\.typ$/, ".pdf"), "%PDF-1.7\nOld output\n");
    const failed = await started();
    await finish(failed, "", 1);
    assert.deepEqual(service.getActions(failed), []);
    const cancelled = await started();
    cancelled.stop();
    await cancelled.completion;
    assert.equal(cancelled.state, "cancelled");
    assert.deepEqual(service.getActions(cancelled), []);
    lumine.config.set("typst-tools.outputFormat", "svg");
    fs.writeFileSync(source.replace(/\.typ$/, ".svg"), "<svg/>\n");
    const svg = await started();
    await finish(svg);
    assert.equal(svg.state, "passed");
    assert.deepEqual(service.getActions(svg), []);
  });

  it("reports a PDF removed after compilation through the shared action error channel", async (t) => {
    const output = source.replace(/\.typ$/, ".pdf");
    const job = await started();
    fs.writeFileSync(output, "%PDF-1.7\nCompiled output\n");
    await finish(job);
    fs.unlinkSync(output);
    const error = t.mock.method(lumine.notifications, "addError", () => {});
    const open = t.mock.method(lumine.workspace, "open", () => {});
    assert.equal(await service.runAction(job, "open-pdf"), false);
    assert.equal(open.mock.callCount(), 0);
    assert.deepEqual(
      error.mock.calls.map((call) => call.arguments),
      [
        [
          "Unable to run task action: Open PDF",
          {
            detail: `Compiled PDF is unavailable: ${output}`,
          },
        ],
      ],
    );
  });

  it("keeps output-opening errors on the shared action error channel without duplicate notifications", async (t) => {
    const job = await started();
    fs.writeFileSync(source.replace(/\.typ$/, ".pdf"), "%PDF-1.7\nCompiled output\n");
    await finish(job);
    t.mock.method(
      lumine.workspace,
      "open",
      (
        (error) => () =>
          Promise.reject(error)
      )(new Error("Cannot open this PDF")),
    );
    const error = t.mock.method(lumine.notifications, "addError", () => {});
    assert.equal(await service.runAction(job, "open-pdf"), false);
    assert.deepEqual(
      error.mock.calls.map((call) => call.arguments),
      [
        [
          "Unable to run task action: Open PDF",
          {
            detail: "Cannot open this PDF",
          },
        ],
      ],
    );
  });

  for (const retirement of ["removed log", "provider", "backend"])
    it(`does not open a PDF when its ${retirement} retires during the action's file check`, async (t) => {
      const output = source.replace(/\.typ$/, ".pdf");
      const job = await started();
      fs.writeFileSync(output, "%PDF-1.7\nCompiled output\n");
      await finish(job);
      const nativeStat = fs.promises.stat;
      let release;
      t.mock.method(fs.promises, "stat", (filePath, ...args) =>
        filePath === output
          ? new Promise((resolve) => {
              release = resolve;
            })
          : nativeStat.call(fs.promises, filePath, ...args),
      );
      const open = t.mock.method(lumine.workspace, "open", () => {});
      const error = t.mock.method(lumine.notifications, "addError", () => {});
      const operation = service.runAction(job, "open-pdf");
      await conditionPromise(() => Boolean(release), "the PDF action's file check");
      if (retirement === "removed log") service.removeLog(job.id);
      else
        await lumine.packages.deactivatePackage(
          retirement === "provider" ? "typst-tools" : "tasks",
        );
      release({ isFile: () => true, size: 32 });
      assert.equal(await operation, false);
      await Promise.resolve();
      assert.equal(open.mock.callCount(), 0);
      assert.equal(error.mock.callCount(), 0);
    });

  it("cancels a pending PDF open when its execution log is removed", async (t) => {
    const job = await started();
    fs.writeFileSync(source.replace(/\.typ$/, ".pdf"), "%PDF-1.7\nCompiled output\n");
    await finish(job);
    let release, signal;
    t.mock.method(lumine.workspace, "open", (_filePath, options) => {
      signal = options.signal;
      return new Promise((resolve) => {
        release = resolve;
      });
    });
    const operation = service.runAction(job, "open-pdf");
    await conditionPromise(() => Boolean(release), "the pending PDF open");
    assert.equal(signal.aborted, false);
    service.removeLog(job.id);
    assert.equal(signal.aborted, true);
    release({});
    assert.equal(await operation, false);
  });

  for (const splitCharacter of ["┌", "é"])
    it(`preserves structured diagnostics when UTF-8 ${splitCharacter} spans chunks`, async () => {
      const job = await started();
      const bytes = Buffer.from("error: café missing\n  ┌─ imported.typ:3:5\n  │ ^^^\n");
      const split = bytes.indexOf(Buffer.from(splitCharacter)) + 1;
      children[0].stderr.write(bytes.subarray(0, split));
      children[0].stderr.write(bytes.subarray(split));
      await finish(job, "", 1);
      assert.deepEqual(job.diagnostics, [
        {
          severity: "error",
          excerpt: "café missing",
          location: {
            file: imported,
            position: [
              [2, 4],
              [2, 7],
            ],
          },
        },
      ]);
      assert.deepEqual(
        main.getMessages(source).map((message) => message.excerpt),
        ["café missing"],
      );
      await conditionPromise(
        () => diagnosticsHub.getMessages().some((message) => message.excerpt === "café missing"),
        "Typst diagnostics from Tasks in the linter",
      );
    });

  it("keeps warnings on success and replaces them with a clean result", async () => {
    const first = await started();
    await finish(first, "warning: unknown font\n");
    assert.equal(first.state, "passed");
    assert.equal(first.diagnostics[0].location.file, source);
    assert.deepEqual(first.diagnostics[0].location.position, [
      [0, 0],
      [0, Number.MAX_SAFE_INTEGER],
    ]);
    const clean = await started();
    await finish(clean);
    assert.deepEqual(main.getMessages(source), []);
  });

  it("turns a failed compilation without a diagnostic into a source diagnostic", async () => {
    const job = await started();
    await finish(job, "", 7);
    assert.equal(job.state, "failed");
    assert.equal(job.diagnostics[0].excerpt, "Compilation failed (exit code 7)");
    assert.equal(job.diagnostics[0].location.file, source);
  });

  it("keeps historical diagnostics but drops a report whose literal import changed during compilation", async () => {
    fs.writeFileSync(source, '#include "imported.typ"\n');
    const job = await started();
    fs.writeFileSync(imported, "Edited imported source\n");
    await finish(job, "error: old imported diagnostic\n  ┌─ imported.typ:3:5\n  │ ^^^\n", 1);
    assert.deepEqual(
      job.diagnostics.map(({ excerpt }) => excerpt),
      ["old imported diagnostic"],
    );
    assert.deepEqual(service.getMessages({ providerId: "typst-tools", filePath: source }), []);
  });

  it("builds independent documents concurrently and scopes cancellation to Typst", async () => {
    const first = await started();
    const second = await started(imported);
    assert.equal(main.getJobs(true).length, 2);
    assert.equal(main.interruptFile(source), true);
    await first.completion;
    assert.equal(first.state, "cancelled");
    assert.equal(second.state, "running");
    await finish(second);
  });

  it("keeps a shared service registration until its last consumer edge leaves", async () => {
    const first = main.consumeTasks(service);
    const second = main.consumeTasks(service);
    leases.push(first, second);
    first.dispose();
    const job = await started();
    second.dispose();
    assert.equal(main.build, service);
    await finish(job);
  });

  it("retires jobs and observations when the provider package deactivates", async () => {
    assert.equal(main.setCompileOnSaveForFile(source, true), true);
    const job = await started();
    await lumine.packages.deactivatePackage("typst-tools");
    await job.completion;
    assert.equal(job.state, "cancelled");
    assert.deepEqual(service.getObserved({ providerId: "typst-tools" }), []);
    assert.equal(service.run({ providerId: "typst-tools", filePath: source }), null);
  });

  it("derives observation from Tasks and retires it with the service", async () => {
    assert.equal(main.setCompileOnSaveForFile(source, true), true);
    assert.deepEqual(main.getCompileOnSaveFiles(), [source]);
    const job = await started();
    assert.equal(main.isBuilding(source), true);
    await lumine.packages.deactivatePackage("tasks");
    await job.completion;
    assert.equal(main.build, null);
    assert.deepEqual(main.getCompileOnSaveFiles(), []);
    assert.equal(lumine.commands.canDispatch(editor.getElement(), "typst-tools:compile"), false);
    assert.equal(lumine.commands.canDispatch(editor.getElement(), "typst-tools:watch"), false);
  });

  it("builds one external source edit without repeating for output writes or duplicate observation hints", async (t) => {
    const hint = sourceObservationHints(t);
    await observeSource();
    fs.writeFileSync(source, "Externally edited Typst source\n");
    await conditionPromise(() => children.length === 1, "the observed Typst compilation", 3000);
    const job = service.getJob({ providerId: "typst-tools", filePath: source });
    assert.equal(job.reason, "save");
    assert.equal(job.state, "running");
    for (const extension of ["pdf", "png", "svg"])
      fs.writeFileSync(source.replace(/\.typ$/, `.${extension}`), `Generated ${extension}\n`);
    hint();
    await timeoutPromise(400);
    assert.equal(children.length, 1);
    await finish(job);
    assert.equal(job.state, "passed");
    for (const extension of ["pdf", "png", "svg"])
      fs.appendFileSync(source.replace(/\.typ$/, `.${extension}`), "Later output update\n");
    hint();
    await timeoutPromise(500);
    assert.equal(children.length, 1);
    assert.deepEqual(service.getJobs({ providerId: "typst-tools" }), [job]);
  });

  it("keeps content-mode observation idle for generated outputs and identical source rewrites", async (t) => {
    const hint = sourceObservationHints(t);
    const observation = await observeSource("content");
    for (const extension of ["pdf", "png", "svg"])
      fs.writeFileSync(source.replace(/\.typ$/, `.${extension}`), `Generated ${extension}\n`);
    fs.writeFileSync(source, fs.readFileSync(source));
    hint();
    assert.equal(await observation.hasChanges(), false);
    assert.ok(children.length === 0);
    assert.deepEqual(service.getJobs({ providerId: "typst-tools" }), []);
    assert.equal(main.isCompileOnSaveEnabledForFile(source), true);
  });

  it("compiles after saving identical source contents in the default observation mode", async (t) => {
    const previousWrite = new Date(Date.now() - 10_000);
    fs.utimesSync(source, previousWrite, previousWrite);
    const contents = fs.readFileSync(source);
    const hint = sourceObservationHints(t);
    await observeSource();
    fs.writeFileSync(source, contents);
    hint();
    await conditionPromise(() => children.length === 1, "the identical Typst source save", 3000);
    const job = service.getJob({ providerId: "typst-tools", filePath: source });
    assert.equal(job.reason, "save");
    await finish(job);
    assert.equal(job.state, "passed");
  });

  it("leaves automatic None-grammar policy to Tasks while observation remains enabled", async (t) => {
    const changes = new Emitter();
    leases.push(changes);
    t.mock.method(
      lumine.fileWatchClient,
      "watchFile",
      (
        (value) => () =>
          value
      )({
        ready: Promise.resolve(),
        closed: Promise.resolve(),
        onDidChange: (callback) => changes.on("change", callback),
        onDidInvalidate: (callback) => changes.on("change", callback),
        onDidError: (callback) => changes.on("error", callback),
        dispose() {},
      }),
    );
    assert.equal(main.setCompileOnSaveForFile(source, true), true);
    editor.setGrammar(lumine.grammars.nullGrammar);
    changes.emit("change");
    await timeoutPromise(200);
    assert.equal(spawn.mock.callCount(), 0);
    assert.equal(main.isCompileOnSaveEnabledForFile(source), true);
  });
});
