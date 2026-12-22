const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const childProcess = require("node:child_process");

describe("Configured Typst executable paths", () => {
  let main, root, scratch, executable;

  beforeEach(async () => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      spyOn(lumine.shell, method).and.returnValue(Promise.resolve());
    spyOn(lumine.application, "openWindow").and.returnValue(Promise.resolve());
    // These tests resolve paths; their placeholder executables are never run.
    spyOn(childProcess, "execFile").and.callFake(() => {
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
    expect(await main.resolveTypstPath()).toEqual({ exePath: target, extraArgs: [] });
    expect(childProcess.execFile).not.toHaveBeenCalled();
  });

  it("preserves the existing command form with extra arguments", async () => {
    lumine.config.set("typst-tools.typstPath", `${executable} --owned-option`);
    expect(await main.resolveTypstPath()).toEqual({
      exePath: executable,
      extraArgs: ["--owned-option"],
    });
    expect(childProcess.execFile).not.toHaveBeenCalled();
  });

  if (process.platform !== "win32") return;

  it("takes the first executable on the Windows PATH and honors PATHEXT order", async () => {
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
    const stat = spyOn(fs, "stat").and.callThrough();
    const { PATH, PATHEXT } = process.env;
    try {
      process.env.PATH = `"${first}";${later}`;
      process.env.PATHEXT = ".CMD;.EXE";
      lumine.config.set("typst-tools.typstPath", `${name.toUpperCase()} --owned-option`);
      const { exePath, extraArgs } = await main.resolveTypstPath();
      expect(exePath?.toLowerCase()).toBe(executable.toLowerCase());
      expect(extraArgs).toEqual(["--owned-option"]);
      await fs.rmdir(preferred);
      await fs.writeFile(preferred, "first preferred executable fixture");
      expect((await main.resolveTypstPath()).exePath?.toLowerCase()).toBe(preferred.toLowerCase());
      expect(
        stat.calls
          .allArgs()
          .some(
            ([candidate]) => typeof candidate === "string" && path.dirname(candidate) === later,
          ),
      ).toBeFalse();
      expect(childProcess.execFile).not.toHaveBeenCalled();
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
      expect((await main.resolveTypstPath()).exePath?.toLowerCase()).toBe(local.toLowerCase());
      lumine.config.set("typst-tools.typstPath", `bin\\${name}.exe`);
      expect((await main.resolveTypstPath()).exePath?.toLowerCase()).toBe(relative.toLowerCase());
      expect(childProcess.execFile).not.toHaveBeenCalled();
    } finally {
      process.chdir(cwd);
    }
  });

  it("cancels the Windows lookup while its filesystem check is pending", async () => {
    const { PATH, PATHEXT } = process.env;
    const started = Promise.withResolvers();
    const pending = Promise.withResolvers();
    const stat = fs.stat;
    const name = "lumine-typst-cancel-fixture";
    const candidate = path.join(scratch, `${name}.exe`);
    const controller = new AbortController();
    const cancelled = new Error("Cancelled compiler lookup");
    spyOn(fs, "stat").and.callFake((file, ...args) => {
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
      await expectAsync(result).toBeRejectedWith(cancelled);
      expect(childProcess.execFile).not.toHaveBeenCalled();
    } finally {
      pending.resolve(null);
      if (PATH === undefined) delete process.env.PATH;
      else process.env.PATH = PATH;
      if (PATHEXT === undefined) delete process.env.PATHEXT;
      else process.env.PATHEXT = PATHEXT;
    }
  });
});
