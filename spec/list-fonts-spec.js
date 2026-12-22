const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

describe("Typst font enumeration", () => {
  let workspaceElement, scratch, pidPath;

  function listFonts() {
    return lumine.commands.dispatch(workspaceElement, "typst-tools:list-fonts");
  }

  function configureCompiler(source, extraArgs = []) {
    const encoded = Buffer.from(source).toString("base64");
    // Keep the fixture source in one configured argument even if the temporary path has spaces.
    const args = ["node", "-e", `eval(Buffer.from("${encoded}","base64").toString())`, "--"];
    lumine.config.set("typst-tools.typstPath", [...args, ...extraArgs].join(" "));
  }

  async function startBlockedCompiler() {
    configureCompiler(`
      process.on("SIGTERM", () => {});
      require("node:fs").writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
      setInterval(() => {}, 1000);
    `);
    const listing = listFonts();
    let pid;
    await conditionPromise(async () => {
      try {
        pid = Number(await fs.readFile(pidPath, "utf8"));
        return pid > 0;
      } catch (error) {
        if (error.code === "ENOENT") return false;
        throw error;
      }
    }, "Typst fixture started");
    return { listing, pid };
  }

  function waitForProcessExit(pid) {
    return conditionPromise(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        if (error.code === "ESRCH") return true;
        throw error;
      }
    }, "Typst fixture exited");
  }

  beforeEach(async () => {
    scratch = await fs.mkdtemp(path.join(os.tmpdir(), "typst-fonts-"));
    pidPath = path.join(scratch, "compiler.pid");
    workspaceElement = lumine.views.getView(lumine.workspace);
    spyOn(lumine.notifications, "addInfo");
    spyOn(lumine.notifications, "addError");
    await lumine.packages.activatePackage("typst-tools");
  });

  afterEach(async () => {
    if (lumine.packages.isPackageActive("typst-tools"))
      await lumine.packages.deactivatePackage("typst-tools");
    if (lumine.packages.isPackageLoaded("typst-tools"))
      await lumine.packages.unloadPackage("typst-tools");
    lumine.config.unset("typst-tools.typstPath");
    await fs.rm(pidPath, { force: true });
    await fs.rmdir(scratch);
  });

  it("keeps the renderer responsive while a slow Typst process returns the font list", async () => {
    configureCompiler("setTimeout(() => console.log(JSON.stringify(process.argv.slice(1))), 400)", [
      "owned-option",
    ]);

    const order = [];
    const heartbeat = delay(0).then(() => order.push("heartbeat"));
    const listing = listFonts().then(() => order.push("fonts"));
    await Promise.all([heartbeat, listing]);

    expect(order).toEqual(["heartbeat", "fonts"]);
    expect(lumine.notifications.addError.calls.allArgs()).toEqual([]);
    expect(lumine.notifications.addInfo).toHaveBeenCalledWith("Available Fonts", {
      detail: '["owned-option","fonts"]\n',
      dismissable: true,
    });
  });

  it("terminates a superseded compiler and only shows the latest font list", async () => {
    const first = await startBlockedCompiler();
    configureCompiler('console.log("New Font")');
    await Promise.all([first.listing, listFonts(), waitForProcessExit(first.pid)]);

    expect(lumine.notifications.addInfo).toHaveBeenCalledOnceWith("Available Fonts", {
      detail: "New Font\n",
      dismissable: true,
    });
    expect(lumine.notifications.addError).not.toHaveBeenCalled();
  });

  it("terminates the old compiler during unload and publishes results from the new activation", async () => {
    const first = await startBlockedCompiler();
    await lumine.packages.deactivatePackage("typst-tools");
    await lumine.packages.unloadPackage("typst-tools");
    await lumine.packages.activatePackage("typst-tools");
    configureCompiler('console.log("New Generation Font")');
    await Promise.all([first.listing, listFonts(), waitForProcessExit(first.pid)]);

    expect(lumine.notifications.addInfo).toHaveBeenCalledOnceWith("Available Fonts", {
      detail: "New Generation Font\n",
      dismissable: true,
    });
    expect(lumine.notifications.addError).not.toHaveBeenCalled();
  });

  it("terminates a stuck compiler and reports the font enumeration timeout", async () => {
    const { listing, pid } = await startBlockedCompiler();
    await listing;
    await waitForProcessExit(pid);

    expect(lumine.notifications.addError).toHaveBeenCalledOnceWith("Failed to list fonts", {
      detail: "Typst timed out while listing fonts.",
      dismissable: true,
    });
    expect(lumine.notifications.addInfo).not.toHaveBeenCalled();
  }, 20000);

  it("offers installation when the compiler is missing", async () => {
    lumine.config.set("typst-tools.typstPath", "lumine-spec-missing-typst-compiler");
    await listFonts();

    expect(lumine.notifications.addError.calls.count()).toBe(1);
    const [title, options] = lumine.notifications.addError.calls.mostRecent().args;
    expect(title).toBe("typst not found");
    expect(options.buttons.map(({ text }) => text)).toEqual(["Install Typst"]);
    expect(lumine.notifications.addInfo).not.toHaveBeenCalled();
  });
});
