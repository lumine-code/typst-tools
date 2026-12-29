const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const { createHash } = require("node:crypto");
const { EventEmitter } = require("node:events");
const fs = require("node:fs/promises");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");
const { PassThrough, Readable } = require("node:stream");
const { promisify } = require("node:util");

describe("Typst installer", () => {
  let scratch, directory, binary, version, installer, archive, metadata, download;
  const windows = process.platform === "win32";
  const tar = windows ? path.join(process.env.SystemRoot, "System32", "tar.exe") : "tar";
  const payload = Buffer.from([0, 1, 0x80, 10, 13, 0xff, 0]);
  const spawn = childProcess.spawn;

  async function fixture(member) {
    const name = installer.getAssetName();
    const source = path.join(scratch, "release");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, member), payload);
    await promisify(childProcess.execFile)(tar, ["-acf", name, "release"], {
      cwd: scratch,
      windowsHide: true,
    });
    archive = await fs.readFile(path.join(scratch, name));
    metadata = {
      tag_name: "v1.2.3",
      assets: [
        {
          name,
          size: archive.length,
          digest: `sha256:${createHash("sha256").update(archive).digest("hex")}`,
          browser_download_url: `https://github.com/typst/typst/releases/download/v1.2.3/${name}`,
        },
      ],
    };
  }

  function mockVersion(t, version = "1.2.3") {
    t.mock.method(childProcess, "spawn", (executable, args, options) => {
      if (executable === tar) return spawn(executable, args, options);
      assert.equal(executable, installer.getBinPath(options.cwd));
      assert.deepEqual(args, ["--version"]);
      return spawn("node", ["-e", `console.log("typst ${version} (test)")`], options);
    });
  }

  async function expectOriginal() {
    assert.equal(await fs.readFile(binary, "utf8"), "previous executable");
    assert.equal(await fs.readFile(version, "utf8"), "v0.9.0");
    assert.deepEqual((await fs.readdir(directory)).sort(), [".version", path.basename(binary)]);
  }

  beforeEach(async (t) => {
    installer = require("../../lib/typst-installer");
    scratch = await fs.mkdtemp(path.join(os.tmpdir(), "typst installer-"));
    directory = path.join(scratch, "user's [bin] & files");
    await fs.mkdir(directory);
    binary = installer.getBinPath(directory);
    version = path.join(directory, ".version");
    await fs.writeFile(binary, "previous executable");
    await fs.writeFile(version, "v0.9.0");
    download = null;
    t.mock.method(https, "get", (url, { signal }, callback) => {
      const response = url.startsWith("https://api.github.com/")
        ? Readable.from([Buffer.from(JSON.stringify(metadata))], { signal })
        : (download ?? Readable.from([archive], { signal }));
      response.headers = {};
      response.statusCode = 200;
      callback(response);
      return new EventEmitter();
    });
  });

  afterEach(async () => {
    await fs.rm(scratch, { recursive: true, force: true });
  });

  it("extracts only the executable and publishes its verified version", async (t) => {
    await fixture(path.basename(binary));
    mockVersion(t);
    assert.deepEqual(await installer.install("latest", { directory }), {
      version: "v1.2.3",
      path: binary,
    });
    assert.deepEqual(await fs.readFile(binary), payload);
    if (!windows) assert.equal((await fs.stat(binary)).mode & 0o100, 0o100);
    assert.deepEqual(await fs.readdir(directory), [path.basename(binary)]);
  });

  it("cancels a partial transfer and removes the incomplete archive", async () => {
    await fixture(path.basename(binary));
    const controller = new AbortController();
    download = new PassThrough();
    const started = Promise.withResolvers();
    download.once("data", () => started.resolve());
    const install = installer.install("latest", { directory, signal: controller.signal });
    const rejected = assert.rejects(install);
    await conditionPromise(() => https.get.mock.callCount() === 2, "Typst requested the asset");
    download.write(archive.subarray(0, 4));
    await started.promise;
    controller.abort();
    await rejected;
    assert.equal(download.destroyed, true);
    await expectOriginal();
  });

  it("rejects a corrupt archive before starting the extractor", async (t) => {
    await fixture(path.basename(binary));
    archive[0] ^= 0xff;
    t.mock.method(childProcess, "spawn", () => {});
    await assert.rejects(
      installer.install("latest", { directory }),
      (error) => error instanceof Error && /integrity/.test(error.message),
    );
    assert.equal(childProcess.spawn.mock.callCount(), 0);
    await expectOriginal();
  });

  it("rejects an archive missing the compiler even with an existing installation", async () => {
    await fixture("README");
    await assert.rejects(
      installer.install("latest", { directory }),
      (error) => error instanceof Error && /exactly one/.test(error.message),
    );
    await expectOriginal();
  });

  it("discards a new binary that reports a different version", async (t) => {
    await fixture(path.basename(binary));
    mockVersion(t, "1.2.2");
    await assert.rejects(
      installer.install("latest", { directory }),
      (error) => error instanceof Error && /does not match/.test(error.message),
    );
    await expectOriginal();
  });

  it("preserves the original installation when replacing a locked executable fails", async (t) => {
    await fixture(path.basename(binary));
    mockVersion(t);
    const rename = fs.rename;
    t.mock.method(fs, "rename", (source, target) => {
      if (target === binary) return Promise.reject(new Error("locked"));
      return rename(source, target);
    });
    await assert.rejects(
      installer.install("latest", { directory }),
      (error) => error instanceof Error && error.message === "locked",
    );
    await expectOriginal();
  });

  it("reports a completed first install even if staging cleanup fails", async (t) => {
    await fixture(path.basename(binary));
    await fs.unlink(binary);
    await fs.unlink(version);
    mockVersion(t);
    const remove = fs.rm;
    t.mock.method(fs, "rm", (target, options) => {
      if (path.basename(target).startsWith(".install-")) return Promise.reject(new Error("locked"));
      return remove(target, options);
    });
    t.mock.method(console, "warn", () => {});
    assert.deepEqual(await installer.install("latest", { directory }), {
      version: "v1.2.3",
      path: binary,
    });
    assert.deepEqual(await fs.readFile(binary), payload);
    const [message, error] = console.warn.mock.calls.at(-1).arguments;
    assert.ok(message.includes("Could not remove"));
    assert.equal(error.message, "locked");
  });

  it(
    "stops a blocked extractor and keeps a concurrent retry isolated",
    { timeout: 15000 },
    async (t) => {
      await fixture(path.basename(binary));
      const controller = new AbortController();
      const started = Promise.withResolvers();
      let blocked;
      t.mock.method(childProcess, "spawn", (executable, args, options) => {
        if (!blocked) {
          blocked = spawn("node", ["-e", "setTimeout(() => {}, 12000)"], options);
          blocked.once("spawn", () => started.resolve(options.cwd));
          return blocked;
        }
        if (args[0] !== "--version") return spawn(executable, args, options);
        return spawn("node", ["-e", 'console.log("typst 1.2.3")'], options);
      });
      const first = installer.install("latest", { signal: controller.signal, directory });
      const cancelled = assert.rejects(first);
      try {
        const stage = await started.promise;
        await installer.install("latest", { directory });
        assert.ok((await fs.readdir(directory)).includes(path.basename(stage)));
        controller.abort();
        await cancelled;
        assert.equal(blocked.exitCode !== null || blocked.signalCode !== null, true);
        assert.deepEqual(await fs.readFile(binary), payload);
        assert.deepEqual(await fs.readdir(directory), [path.basename(binary)]);
      } finally {
        controller.abort();
        if (blocked && blocked.exitCode === null && blocked.signalCode === null)
          blocked.kill("SIGKILL");
      }
    },
  );
});

describe("Typst install command", () => {
  let installer, main;

  beforeEach(async (t) => {
    main = (await lumine.packages.activatePackage("typst-tools")).mainModule;
    installer = require("../../lib/typst-installer");
    t.mock.method(lumine.notifications, "addInfo");
    t.mock.method(lumine.notifications, "addSuccess", () => {});
    t.mock.method(lumine.notifications, "addError", () => {});
  });

  afterEach(async () => {
    if (lumine.packages.isPackageActive("typst-tools"))
      await lumine.packages.deactivatePackage("typst-tools");
    if (lumine.packages.isPackageLoaded("typst-tools"))
      await lumine.packages.unloadPackage("typst-tools");
  });

  it("cancels the superseded request and ignores its late failure", async (t) => {
    const old = Promise.withResolvers();
    const result = { version: "v1.2.3", path: installer.getBinPath() };
    t.mock.method(
      installer,
      "install",
      globalThis.mockResult.sequence([old.promise, Promise.resolve(result)]),
    );
    const first = main.installTypst();
    const { signal } = installer.install.mock.calls.at(0).arguments[1];
    await main.installTypst();
    assert.equal(signal.aborted, true);
    old.reject(new Error("late failure"));
    await first;
    assert.equal(lumine.notifications.addError.mock.callCount(), 0);
    assert.equal(lumine.notifications.addSuccess.mock.callCount(), 1);
    const [previous, current] = lumine.notifications.addInfo.mock.calls;
    const { sequence } = current.arguments[1];
    assert.equal(typeof sequence, "symbol");
    assert.notEqual(previous.arguments[1].sequence, sequence);
    assert.equal(lumine.notifications.addSuccess.mock.calls[0].arguments[1].sequence, sequence);
    for (const { result } of lumine.notifications.addInfo.mock.calls) {
      assert.equal(result.isDismissed(), true);
    }
  });

  it("links a failed install to its own progress notification", async (t) => {
    t.mock.method(installer, "install", async () => {
      throw new Error("Installation failed");
    });
    await main.installTypst();
    const progress = lumine.notifications.addInfo.mock.calls.at(-1).result;
    const failure = lumine.notifications.addError.mock.calls.at(-1);
    assert.equal(typeof failure.arguments[1].sequence, "symbol");
    assert.equal(failure.arguments[1].sequence, progress.getOptions().sequence);
    assert.equal(progress.isDismissed(), true);
  });

  it("cancels from the notification or on deactivation and discards late results", async (t) => {
    const cancelled = Promise.withResolvers();
    const retired = Promise.withResolvers();
    t.mock.method(
      installer,
      "install",
      globalThis.mockResult.sequence([cancelled.promise, retired.promise]),
    );
    const first = main.installTypst();
    const notification = lumine.notifications.addInfo.mock.calls.at(0).result;
    notification.getOptions().buttons[0].onDidClick();
    assert.equal(installer.install.mock.calls.at(0).arguments[1].signal.aborted, true);
    assert.equal(notification.isDismissed(), true);
    const second = main.installTypst();
    const order = [];
    const deactivation = lumine.packages
      .deactivatePackage("typst-tools")
      .then(() => order.push("deactivated"));
    await conditionPromise(
      () => installer.install.mock.calls.at(-1).arguments[1].signal.aborted,
      "deactivation aborted the running installation",
    );
    retired.resolve({});
    await second;
    await flushMicrotasks();
    assert.deepEqual(order, []);
    cancelled.resolve({});
    await Promise.all([first, deactivation]);
    assert.deepEqual(order, ["deactivated"]);
    assert.equal(lumine.notifications.addError.mock.callCount(), 0);
    assert.equal(lumine.notifications.addSuccess.mock.callCount(), 0);
  });
});
