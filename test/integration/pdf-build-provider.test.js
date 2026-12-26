const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { Disposable } = require("lumine");

describe("Typst's PDF build provider", () => {
  let main, buildMain, backend, provider, directory, source, output, children, leases;

  beforeEach(async (t) => {
    children = [];
    leases = [];
    const nativeSpawn = childProcess.spawn;
    t.mock.method(childProcess, "spawn", (command, ...args) => {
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
    const build = await lumine.packages.activatePackage("tasks");
    buildMain = build.mainModule;
    backend = buildMain.provideTasks();
    main = (await lumine.packages.activatePackage("typst-tools")).mainModule;
    provider = main.providePdfBuildProvider();
    t.mock.method(
      main,
      "resolveTypstPath",
      (
        (value) => () =>
          value
      )({ exePath: "typst", extraArgs: [] }),
    );
    directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "typst-pdf-provider-")),
    );
    source = path.join(directory, "main.typ");
    output = path.join(directory, "main.pdf");
    fs.writeFileSync(source, "Owned Typst source\n");
  });

  afterEach(async () => {
    for (const lease of leases) lease.dispose();
    await lumine.packages.deactivatePackage("typst-tools");
    await lumine.packages.deactivatePackage("tasks");
    for (const child of children) {
      child.stdout.destroy();
      child.stderr.destroy();
    }
    await lumine.fileWatchClient.settlePendingTeardown();
    lumine.config.unset("typst-tools.outputFormat");
    const resolved = fs.realpathSync.native(directory);
    const relative = path.relative(fs.realpathSync.native(os.tmpdir()), resolved);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
      throw new Error("Unsafe Typst PDF provider fixture cleanup");
    await fs.promises.rm(resolved, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  });

  function holdStat(t, filePath = source) {
    const nativeStat = fs.promises.stat;
    let release, enter;
    const entered = new Promise((resolve) => (enter = resolve));
    t.mock.method(fs.promises, "stat", (candidate, ...args) =>
      candidate === filePath
        ? new Promise((resolve) => {
            release = resolve;
            enter();
          })
        : nativeStat.call(fs.promises, candidate, ...args),
    );
    return { entered, release: () => release({ isFile: () => true }) };
  }

  it("exchanges a stable provider through the PDF service contract", () => {
    let consumed;
    leases.push(
      lumine.packages.serviceHub.consume("pdf-view.build-provider", "^1.0.0", (value) => {
        if (value.id === "typst-tools") consumed = value;
      }),
    );
    assert.equal(consumed, provider);
    assert.equal(main.providePdfBuildProvider(), provider);
    assert.equal(provider.id, "typst-tools");
  });

  it("resolves an existing same-basename Typst source without claiming backend ownership", async () => {
    assert.equal(
      await provider.resolveSource(output, { signal: new AbortController().signal }),
      source,
    );
    assert.equal(backend.getArtifactTarget(output), null);
    assert.equal(await provider.resolveSource(path.join(directory, "missing.pdf")), null);
    assert.equal(await provider.resolveSource(source), null);
  });

  it("validates restored hints against the expected output and configured format", async () => {
    const otherSource = path.join(directory, "other.typ");
    fs.writeFileSync(otherSource, "Other document\n");
    assert.equal(await provider.resolveSource(output, { sourcePath: source }), source);
    assert.equal(
      await provider.resolveSource(path.join(directory, "custom.pdf"), { sourcePath: otherSource }),
      null,
    );
    assert.equal(await provider.resolveSource(output, { sourcePath: otherSource }), source);
    lumine.config.set("typst-tools.outputFormat", "svg");
    assert.equal(await provider.resolveSource(output, { sourcePath: source }), null);
  });

  it("honors authoritative custom-output metadata and rejects a foreign provider claim", async () => {
    const custom = path.join(directory, "rendered", "custom.pdf");
    backend.associateArtifact({ providerId: "typst-tools", filePath: source }, custom);
    assert.equal(await provider.resolveSource(custom), source);
    const foreign = backend.registerProvider({
      id: "foreign",
      name: "Foreign",
      supports: () => true,
      prepare: () => ({ cmd: "unused" }),
    });
    leases.push(foreign);
    backend.associateArtifact({ providerId: "foreign", filePath: source }, output);
    assert.equal(await provider.resolveSource(output, { sourcePath: source }), null);
  });

  it("resolves shared output ownership through a directory alias before a same-name source", async () => {
    const rendered = path.join(directory, "rendered");
    const alias = path.join(directory, "alias");
    fs.mkdirSync(rendered);
    fs.symlinkSync(rendered, alias, process.platform === "win32" ? "junction" : "dir");
    leases.push(new Disposable(() => fs.unlinkSync(alias)));
    fs.writeFileSync(path.join(rendered, "published.typ"), "Adjacent document\n");
    const custom = path.join(rendered, "published.pdf");
    backend.associateArtifact({ providerId: "typst-tools", filePath: source }, custom);

    assert.equal(await provider.resolveSource(path.join(alias, "published.pdf")), source);
  });

  it("rebinds output activity as Tasks backends arrive and retire", async (t) => {
    function observe(service) {
      const reports = [];
      t.mock.method(service, "observeArtifactActivity", (filePath, callback) => {
        const dispose = t.mock.fn();
        reports.push({ filePath, callback, dispose });
        return new Disposable(dispose);
      });
      return reports;
    }
    const reports = observe(backend);
    const seen = t.mock.fn();
    const observation = provider.observeBuilding(output, seen);
    leases.push(observation);
    assert.equal(reports[0].filePath, output);
    reports[0].callback(false);
    const other = new backend.constructor();
    const otherReports = observe(other);
    const edge = main.consumeTasks(other);
    try {
      assert.equal(reports[0].dispose.mock.callCount(), 1);
      assert.equal(otherReports[0].filePath, output);
      otherReports[0].callback(true);
      reports[0].callback(false);
      edge.dispose();
      assert.equal(otherReports[0].dispose.mock.callCount(), 1);
      assert.equal(reports[1].filePath, output);
      reports[1].callback(false);
      reports[0].callback(true);
      assert.deepEqual(
        seen.mock.calls.map((call) => call.arguments),
        [[false], [true], [false]],
      );
    } finally {
      edge.dispose();
      observation.dispose();
      await other.dispose();
    }
    assert.equal(reports[1].dispose.mock.callCount(), 1);
  });

  it("keeps availability and busy checks free of filesystem and compiler discovery", (t) => {
    const lookup = t.mock.method(fs, "existsSync", () => {
      throw new Error("No synchronous discovery");
    });
    const stat = t.mock.method(fs.promises, "stat", () => {
      throw new Error("No asynchronous discovery");
    });
    assert.equal(provider.canBuild(source), true);
    assert.equal(provider.canBuild(output), false);
    assert.equal(provider.isBuilding(output), false);
    assert.equal(main.resolveTypstPath.mock.callCount(), 0);
    assert.equal(lookup.mock.callCount(), 0);
    assert.equal(stat.mock.callCount(), 0);
    lookup.mock.restore();
    stat.mock.restore();
  });

  it("builds through the real shared backend and reports output-specific concurrent work", async (t) => {
    const second = path.join(directory, "second.typ");
    fs.writeFileSync(second, "Second document\n");
    const builds = t.mock.fn();
    const activity = [];
    leases.push(
      provider.onDidChangeBuilds(builds),
      provider.observeBuilding(output, (building) => activity.push(building)),
    );
    await conditionPromise(() => activity.at(-1) === false, "initial PDF activity");
    const firstJob = provider.build(source);
    const secondJob = provider.build(second);
    await conditionPromise(() => firstJob.state === "running" && secondJob.state === "running");
    await conditionPromise(() => activity.at(-1) === true, "active PDF reservation");
    assert.equal(provider.canBuild(source), false);
    assert.equal(provider.build(source), null);
    assert.equal(provider.isBuilding(output), true);
    assert.equal(provider.isBuilding(second.replace(/\.typ$/, ".pdf")), true);
    assert.equal(provider.isBuilding(path.join(directory, "unrelated.pdf")), false);
    firstJob.process.emit("close", 0, null);
    await firstJob.completion;
    await conditionPromise(() => activity.at(-1) === false, "retired PDF reservation");
    assert.deepEqual(activity, [false, true, false]);
    assert.equal(provider.isBuilding(output), false);
    assert.equal(provider.canBuild(source), true);
    assert.equal(provider.isBuilding(second.replace(/\.typ$/, ".pdf")), true);
    assert.ok(builds.mock.callCount() > 0);
    secondJob.process.emit("close", 0, null);
    await secondJob.completion;
  });

  it("toggles observation for a closed source through the real backend without building or opening a panel", async (t) => {
    assert.equal(
      lumine.workspace.getTextEditors().some((editor) => editor.getPath() === source),
      false,
    );
    const hints = t.mock.method(lumine.notifications, "addHint", () => {});
    const infos = t.mock.method(lumine.notifications, "addInfo", () => {});
    const successes = t.mock.method(lumine.notifications, "addSuccess", () => {});
    const builds = t.mock.fn();
    leases.push(provider.onDidChangeBuilds(builds));
    assert.equal(provider.canToggleCompileOnSave(source), true);
    assert.equal(provider.isCompileOnSaveEnabled(source), false);
    assert.equal(provider.toggleCompileOnSave(source), true);
    assert.equal(provider.isCompileOnSaveEnabled(source), true);
    assert.deepEqual(backend.getObserved({ providerId: "typst-tools" }), [
      { providerId: "typst-tools", filePath: source },
    ]);
    assert.equal(provider.toggleCompileOnSave(source), true);
    assert.equal(provider.isCompileOnSaveEnabled(source), false);
    assert.deepEqual(backend.getObserved({ providerId: "typst-tools" }), []);
    await timeoutPromise(200);
    assert.deepEqual(backend.getJobs({ providerId: "typst-tools" }), []);
    assert.equal(buildMain.panel, null);
    assert.equal(builds.mock.callCount(), 2);
    assert.equal(hints.mock.callCount(), 0);
    assert.equal(infos.mock.callCount(), 0);
    assert.equal(successes.mock.callCount(), 0);
  });

  it("keeps observation predicates pure and restricts them to absolute Typst paths", (t) => {
    assert.equal(provider.toggleCompileOnSave(source), true);
    const lookup = t.mock.method(fs, "existsSync", () => {
      throw new Error("No filesystem discovery");
    });
    const stat = t.mock.method(fs.promises, "stat", () => {
      throw new Error("No filesystem discovery");
    });
    const job = t.mock.method(backend, "getJob", () => {
      throw new Error("Observation does not depend on a running job");
    });
    assert.equal(provider.canToggleCompileOnSave(source), true);
    assert.equal(provider.isCompileOnSaveEnabled(source), true);
    for (const candidate of [path.basename(source), output, null, source + "\0"]) {
      assert.equal(provider.canToggleCompileOnSave(candidate), false);
      assert.equal(provider.isCompileOnSaveEnabled(candidate), false);
      assert.equal(provider.toggleCompileOnSave(candidate), false);
    }
    assert.equal(lookup.mock.callCount(), 0);
    assert.equal(stat.mock.callCount(), 0);
    assert.equal(job.mock.callCount(), 0);
    lookup.mock.restore();
    stat.mock.restore();
    job.mock.restore();
  });

  it("lets compile-on-save change during compilation without stopping or duplicating that execution", async () => {
    const job = provider.build(source);
    await conditionPromise(() => job.state === "running");
    assert.equal(provider.canBuild(source), false);
    assert.equal(provider.canToggleCompileOnSave(source), true);
    assert.equal(provider.toggleCompileOnSave(source), true);
    assert.equal(provider.isCompileOnSaveEnabled(source), true);
    assert.equal(provider.toggleCompileOnSave(source), true);
    assert.equal(provider.isCompileOnSaveEnabled(source), false);
    assert.equal(children[0].kill.mock.callCount(), 0);
    assert.deepEqual(backend.getJobs({ providerId: "typst-tools" }), [job]);
    children[0].emit("close", 0, null);
    await job.completion;
  });

  it("emits source changes for foreign metadata and backend withdrawal or arrival", async (t) => {
    const sources = t.mock.fn();
    const builds = t.mock.fn();
    leases.push(provider.onDidChangeSources(sources), provider.onDidChangeBuilds(builds));
    const foreign = backend.registerProvider({
      id: "foreign",
      name: "Foreign",
      supports: () => true,
      prepare: () => ({ cmd: "unused" }),
    });
    leases.push(foreign);
    backend.associateArtifact({ providerId: "foreign", filePath: source }, output);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        sources.mock.calls,
        [{ pdfPath: output }],
      ),
    );
    await lumine.packages.deactivatePackage("tasks");
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        sources.mock.calls,
        [{}],
      ),
    );
    assert.ok(builds.mock.callCount() > 0);
    assert.equal(provider.canBuild(source), false);
    assert.equal(provider.canToggleCompileOnSave(source), false);
    assert.equal(provider.isCompileOnSaveEnabled(source), false);
    assert.equal(provider.toggleCompileOnSave(source), false);
    sources.mock.resetCalls();
    await lumine.packages.activatePackage("tasks");
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        sources.mock.calls,
        [{}],
      ),
    );
    assert.equal(provider.canBuild(source), true);
    assert.equal(provider.canToggleCompileOnSave(source), true);
  });

  it("keeps duplicate backend leases from multiplying events or retiring a live provider", async (t) => {
    const first = main.consumeTasks(backend);
    const second = main.consumeTasks(backend);
    leases.push(first, second);
    const builds = t.mock.fn();
    leases.push(provider.onDidChangeBuilds(builds));
    const job = provider.build(source);
    await conditionPromise(() => job.state === "running");
    builds.mock.resetCalls();
    first.dispose();
    second.dispose();
    children[0].stdout.write("one transport update\n");
    assert.equal(builds.mock.callCount(), 1);
    assert.equal(provider.isBuilding(output), true);
    children[0].emit("close", 0, null);
    await job.completion;
  });

  it("aborts source lookup when its filesystem result arrives after cancellation", async (t) => {
    const { entered, release } = holdStat(t);
    const controller = new AbortController();
    const pending = provider.resolveSource(output, { signal: controller.signal });
    await entered;
    controller.abort();
    release();
    await assert.rejects(pending, Error);
  });

  it("rejects a source result when metadata changes during its filesystem check", async (t) => {
    const custom = path.join(directory, "custom.pdf");
    backend.associateArtifact({ providerId: "typst-tools", filePath: source }, custom);
    const { entered, release } = holdStat(t);
    const pending = provider.resolveSource(custom);
    await entered;
    const foreign = backend.registerProvider({
      id: "foreign",
      name: "Foreign",
      supports: () => true,
      prepare: () => ({ cmd: "unused" }),
    });
    leases.push(foreign);
    backend.associateArtifact({ providerId: "foreign", filePath: source }, custom);
    release();
    assert.equal(await pending, null);
  });

  it("drops pending source results when its backend generation disappears", async (t) => {
    const { entered, release } = holdStat(t);
    const pending = provider.resolveSource(output);
    await entered;
    await lumine.packages.deactivatePackage("tasks");
    release();
    assert.equal(await pending, null);
  });

  it("keeps retained payloads inert after retirement and reacquires a fresh package generation", async (t) => {
    const { entered, release } = holdStat(t);
    const pending = provider.resolveSource(output);
    await entered;
    const sources = t.mock.fn();
    leases.push(provider.onDidChangeSources(sources));
    await lumine.packages.deactivatePackage("typst-tools");
    // Backend withdrawal can be reported before the package's retirement hook.
    sources.mock.resetCalls();
    release();
    assert.equal(await pending, null);
    assert.equal(provider.canBuild(source), false);
    assert.equal(provider.build(source), null);
    assert.equal(provider.isBuilding(output), false);
    assert.equal(provider.canToggleCompileOnSave(source), false);
    assert.equal(provider.isCompileOnSaveEnabled(source), false);
    assert.equal(provider.toggleCompileOnSave(source), false);
    assert.equal(await provider.resolveSource(output), null);
    main = (await lumine.packages.activatePackage("typst-tools")).mainModule;
    const current = main.providePdfBuildProvider();
    assert.notEqual(current, provider);
    backend.associateArtifact({ providerId: "typst-tools", filePath: source }, output);
    assert.equal(sources.mock.callCount(), 0);
    assert.equal(current.canBuild(source), true);
    assert.equal(current.canToggleCompileOnSave(source), true);
    assert.equal(provider.toggleCompileOnSave(source), false);
    assert.deepEqual(backend.getObserved({ providerId: "typst-tools" }), []);
  });
});
