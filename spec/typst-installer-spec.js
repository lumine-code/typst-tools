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

  function mockVersion(version = "1.2.3") {
    spyOn(childProcess, "spawn").and.callFake((executable, args, options) => {
      if (executable === tar) return spawn(executable, args, options);
      expect(executable).toBe(installer.getBinPath(options.cwd));
      expect(args).toEqual(["--version"]);
      return spawn("node", ["-e", `console.log("typst ${version} (test)")`], options);
    });
  }

  async function expectOriginal() {
    expect(await fs.readFile(binary, "utf8")).toBe("previous executable");
    expect(await fs.readFile(version, "utf8")).toBe("v0.9.0");
    expect((await fs.readdir(directory)).sort()).toEqual([".version", path.basename(binary)]);
  }

  beforeEach(async () => {
    installer = require("../lib/typst-installer");
    scratch = await fs.mkdtemp(path.join(os.tmpdir(), "typst installer-"));
    directory = path.join(scratch, "user's [bin] & files");
    await fs.mkdir(directory);
    binary = installer.getBinPath(directory);
    version = path.join(directory, ".version");
    await fs.writeFile(binary, "previous executable");
    await fs.writeFile(version, "v0.9.0");
    download = null;
    spyOn(https, "get").and.callFake((url, { signal }, callback) => {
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

  it("extracts only the executable and publishes its verified version", async () => {
    await fixture(path.basename(binary));
    mockVersion();
    expect(await installer.install("latest", { directory })).toEqual({
      version: "v1.2.3",
      path: binary,
    });
    expect(await fs.readFile(binary)).toEqual(payload);
    if (!windows) expect((await fs.stat(binary)).mode & 0o100).toBe(0o100);
    expect(await fs.readdir(directory)).toEqual([path.basename(binary)]);
  });

  it("cancels a partial transfer and removes the incomplete archive", async () => {
    await fixture(path.basename(binary));
    const controller = new AbortController();
    download = new PassThrough();
    const started = Promise.withResolvers();
    download.once("data", () => started.resolve());
    const install = installer.install("latest", { directory, signal: controller.signal });
    const rejected = expectAsync(install).toBeRejected();
    await conditionPromise(() => https.get.calls.count() === 2, "Typst requested the asset");
    download.write(archive.subarray(0, 4));
    await started.promise;
    controller.abort();
    await rejected;
    expect(download.destroyed).toBeTrue();
    await expectOriginal();
  });

  it("rejects a corrupt archive before starting the extractor", async () => {
    await fixture(path.basename(binary));
    archive[0] ^= 0xff;
    spyOn(childProcess, "spawn");
    await expectAsync(installer.install("latest", { directory })).toBeRejectedWithError(
      /integrity/,
    );
    expect(childProcess.spawn).not.toHaveBeenCalled();
    await expectOriginal();
  });

  it("rejects an archive missing the compiler even with an existing installation", async () => {
    await fixture("README");
    await expectAsync(installer.install("latest", { directory })).toBeRejectedWithError(
      /exactly one/,
    );
    await expectOriginal();
  });

  it("discards a new binary that reports a different version", async () => {
    await fixture(path.basename(binary));
    mockVersion("1.2.2");
    await expectAsync(installer.install("latest", { directory })).toBeRejectedWithError(
      /does not match/,
    );
    await expectOriginal();
  });

  it("preserves the original installation when replacing a locked executable fails", async () => {
    await fixture(path.basename(binary));
    mockVersion();
    const rename = fs.rename;
    spyOn(fs, "rename").and.callFake((source, target) => {
      if (target === binary) return Promise.reject(new Error("locked"));
      return rename(source, target);
    });
    await expectAsync(installer.install("latest", { directory })).toBeRejectedWithError("locked");
    await expectOriginal();
  });

  it("reports a completed first install even if staging cleanup fails", async () => {
    await fixture(path.basename(binary));
    await fs.unlink(binary);
    await fs.unlink(version);
    mockVersion();
    const remove = fs.rm;
    spyOn(fs, "rm").and.callFake((target, options) => {
      if (path.basename(target).startsWith(".install-")) return Promise.reject(new Error("locked"));
      return remove(target, options);
    });
    spyOn(console, "warn");
    expect(await installer.install("latest", { directory })).toEqual({
      version: "v1.2.3",
      path: binary,
    });
    expect(await fs.readFile(binary)).toEqual(payload);
    const [message, error] = console.warn.calls.mostRecent().args;
    expect(message).toContain("Could not remove");
    expect(error.message).toBe("locked");
  });

  it("stops a blocked extractor and keeps a concurrent retry isolated", async () => {
    await fixture(path.basename(binary));
    const controller = new AbortController();
    const started = Promise.withResolvers();
    let blocked;
    spyOn(childProcess, "spawn").and.callFake((executable, args, options) => {
      if (!blocked) {
        blocked = spawn("node", ["-e", "setTimeout(() => {}, 12000)"], options);
        blocked.once("spawn", () => started.resolve(options.cwd));
        return blocked;
      }
      if (args[0] !== "--version") return spawn(executable, args, options);
      return spawn("node", ["-e", 'console.log("typst 1.2.3")'], options);
    });
    const first = installer.install("latest", { signal: controller.signal, directory });
    const cancelled = expectAsync(first).toBeRejected();
    try {
      const stage = await started.promise;
      await installer.install("latest", { directory });
      expect(await fs.readdir(directory)).toContain(path.basename(stage));
      controller.abort();
      await cancelled;
      expect(blocked.exitCode !== null || blocked.signalCode !== null).toBeTrue();
      expect(await fs.readFile(binary)).toEqual(payload);
      expect(await fs.readdir(directory)).toEqual([path.basename(binary)]);
    } finally {
      controller.abort();
      if (blocked && blocked.exitCode === null && blocked.signalCode === null)
        blocked.kill("SIGKILL");
    }
  }, 15000);
});

describe("Typst install command", () => {
  let installer, main;

  beforeEach(async () => {
    main = (await lumine.packages.activatePackage("typst-tools")).mainModule;
    installer = require("../lib/typst-installer");
    spyOn(lumine.notifications, "addInfo").and.callThrough();
    spyOn(lumine.notifications, "addSuccess");
    spyOn(lumine.notifications, "addError");
  });

  afterEach(async () => {
    if (lumine.packages.isPackageActive("typst-tools"))
      await lumine.packages.deactivatePackage("typst-tools");
    if (lumine.packages.isPackageLoaded("typst-tools"))
      await lumine.packages.unloadPackage("typst-tools");
  });

  it("cancels the superseded request and ignores its late failure", async () => {
    const old = Promise.withResolvers();
    const result = { version: "v1.2.3", path: installer.getBinPath() };
    spyOn(installer, "install").and.returnValues(old.promise, Promise.resolve(result));
    const first = main.installTypst();
    const { signal } = installer.install.calls.first().args[1];
    await main.installTypst();
    expect(signal.aborted).toBeTrue();
    old.reject(new Error("late failure"));
    await first;
    expect(lumine.notifications.addError).not.toHaveBeenCalled();
    expect(lumine.notifications.addSuccess).toHaveBeenCalledTimes(1);
    expect(
      lumine.notifications.addInfo.calls
        .all()
        .every(({ returnValue }) => returnValue.isDismissed()),
    ).toBeTrue();
  });

  it("cancels from the notification or on deactivation and discards late results", async () => {
    const cancelled = Promise.withResolvers();
    const retired = Promise.withResolvers();
    spyOn(installer, "install").and.returnValues(cancelled.promise, retired.promise);
    const first = main.installTypst();
    const notification = lumine.notifications.addInfo.calls.first().returnValue;
    notification.getOptions().buttons[0].onDidClick();
    expect(installer.install.calls.first().args[1].signal.aborted).toBeTrue();
    expect(notification.isDismissed()).toBeTrue();
    const second = main.installTypst();
    const order = [];
    const deactivation = lumine.packages
      .deactivatePackage("typst-tools")
      .then(() => order.push("deactivated"));
    await conditionPromise(
      () => installer.install.calls.mostRecent().args[1].signal.aborted,
      "deactivation aborted the running installation",
    );
    retired.resolve({});
    await second;
    await flushMicrotasks();
    expect(order).toEqual([]);
    cancelled.resolve({});
    await Promise.all([first, deactivation]);
    expect(order).toEqual(["deactivated"]);
    expect(lumine.notifications.addError).not.toHaveBeenCalled();
    expect(lumine.notifications.addSuccess).not.toHaveBeenCalled();
  });
});
