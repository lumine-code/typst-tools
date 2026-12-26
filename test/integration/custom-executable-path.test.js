const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const childProcess = require("node:child_process");

describe("Configured Typst executable paths", () => {
  let main, root, scratch, executable;

  beforeEach(async (t) => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      t.mock.method(
        lumine.shell,
        method,
        (
          (value) => () =>
            value
        )(Promise.resolve()),
      );
    t.mock.method(
      lumine.application,
      "openWindow",
      (
        (value) => () =>
          value
      )(Promise.resolve()),
    );
    // These tests resolve paths; their placeholder executables are never run.
    t.mock.method(childProcess, "execFile", () => {
      throw new Error("Owned PATH lookup miss");
    });
    root = await fs.realpath(os.tmpdir());
    scratch = await fs.realpath(await fs.mkdtemp(path.join(root, "typst-path-")));
    executable = path.join(scratch, process.platform === "win32" ? "typst.exe" : "typst");
    await fs.writeFile(executable, "owned path fixture");
    main = (await lumine.packages.activatePackage("typst-tools")).mainModule;
  });

  afterEach(async () => {
    if (lumine.packages.isPackageActive("typst-tools"))
      await lumine.packages.deactivatePackage("typst-tools");
    if (lumine.packages.isPackageLoaded("typst-tools"))
      await lumine.packages.unloadPackage("typst-tools");
    lumine.config.unset("typst-tools.typstPath");
    const resolved = await fs.realpath(scratch);
    const relative = path.relative(root, resolved);
    if (
      !relative ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    )
      throw new Error("Fixture cleanup escaped the owned temporary root.");
    await fs.rm(resolved, { recursive: true, force: true });
    main = root = scratch = executable = null;
  });

  it("resolves an existing absolute executable path containing spaces without a PATH lookup", async () => {
    const directory = path.join(scratch, "Compiler With Spaces");
    await fs.mkdir(directory);
    const target = path.join(directory, path.basename(executable));
    await fs.writeFile(target, "owned path fixture");
    lumine.config.set("typst-tools.typstPath", target);
    assert.deepEqual(await main.resolveTypstPath(), { exePath: target, extraArgs: [] });
    assert.equal(childProcess.execFile.mock.callCount(), 0);
  });

  it("preserves the existing command form with extra arguments", async () => {
    lumine.config.set("typst-tools.typstPath", `${executable} --owned-option`);
    assert.deepEqual(await main.resolveTypstPath(), {
      exePath: executable,
      extraArgs: ["--owned-option"],
    });
    assert.equal(childProcess.execFile.mock.callCount(), 0);
  });

  if (process.platform !== "win32") return;

  it("takes the first executable on the Windows PATH and honors PATHEXT order", async (t) => {
    const first = path.join(scratch, "Compiler With Spaces");
    const later = path.join(scratch, "Later Compiler");
    await fs.mkdir(first);
    await fs.mkdir(later);
    const name = "lumine-typst-path-fixture";
    const executable = path.join(first, `${name}.exe`);
    const preferred = path.join(first, `${name}.cmd`);
    await fs.mkdir(preferred);
    await fs.writeFile(executable, "first executable fixture");
    await fs.writeFile(path.join(later, `${name}.cmd`), "later executable fixture");
    const stat = t.mock.method(fs, "stat");
    const { PATH, PATHEXT } = process.env;
    try {
      process.env.PATH = `"${first}";${later}`;
      process.env.PATHEXT = ".CMD;.EXE";
      lumine.config.set("typst-tools.typstPath", `${name.toUpperCase()} --owned-option`);
      const { exePath, extraArgs } = await main.resolveTypstPath();
      assert.equal(exePath?.toLowerCase(), executable.toLowerCase());
      assert.deepEqual(extraArgs, ["--owned-option"]);
      await fs.rmdir(preferred);
      await fs.writeFile(preferred, "first preferred executable fixture");
      assert.equal((await main.resolveTypstPath()).exePath?.toLowerCase(), preferred.toLowerCase());
      assert.equal(
        stat.mock.calls
          .map((call) => call.arguments)
          .some(
            ([candidate]) => typeof candidate === "string" && path.dirname(candidate) === later,
          ),
        false,
      );
      assert.equal(childProcess.execFile.mock.callCount(), 0);
    } finally {
      if (PATH === undefined) delete process.env.PATH;
      else process.env.PATH = PATH;
      if (PATHEXT === undefined) delete process.env.PATHEXT;
      else process.env.PATHEXT = PATHEXT;
    }
  });

  it("checks the current directory and resolves an explicit relative Windows command", async () => {
    const bin = path.join(scratch, "bin");
    await fs.mkdir(bin);
    const name = "lumine-typst-current-fixture";
    const local = path.join(scratch, `${name}.exe`);
    const relative = path.join(bin, `${name}.exe`);
    await fs.writeFile(local, "current executable fixture");
    await fs.writeFile(relative, "relative executable fixture");
    const cwd = process.cwd();
    try {
      process.chdir(scratch);
      lumine.config.set("typst-tools.typstPath", name);
      assert.equal((await main.resolveTypstPath()).exePath?.toLowerCase(), local.toLowerCase());
      lumine.config.set("typst-tools.typstPath", `bin\\${name}.exe`);
      assert.equal((await main.resolveTypstPath()).exePath?.toLowerCase(), relative.toLowerCase());
      assert.equal(childProcess.execFile.mock.callCount(), 0);
    } finally {
      process.chdir(cwd);
    }
  });

  it("cancels the Windows lookup while its filesystem check is pending", async (t) => {
    const { PATH, PATHEXT } = process.env;
    const started = Promise.withResolvers();
    const pending = Promise.withResolvers();
    const stat = fs.stat;
    const name = "lumine-typst-cancel-fixture";
    const candidate = path.join(scratch, `${name}.exe`);
    const controller = new AbortController();
    const cancelled = new Error("Cancelled compiler lookup");
    t.mock.method(fs, "stat", (file, ...args) => {
      if (file.toLowerCase() !== candidate.toLowerCase()) return stat(file, ...args);
      started.resolve();
      return pending.promise;
    });
    try {
      process.env.PATH = scratch;
      process.env.PATHEXT = ".EXE";
      lumine.config.set("typst-tools.typstPath", name);
      const result = main.resolveTypstPath(controller.signal);
      await started.promise;
      controller.abort(cancelled);
      await assert.rejects(
        result,
        (
          (expected) => (error) =>
            isDeepStrictEqual(error, expected)
        )(cancelled),
      );
      assert.equal(childProcess.execFile.mock.callCount(), 0);
    } finally {
      pending.resolve(null);
      if (PATH === undefined) delete process.env.PATH;
      else process.env.PATH = PATH;
      if (PATHEXT === undefined) delete process.env.PATHEXT;
      else process.env.PATHEXT = PATHEXT;
    }
  });
});
