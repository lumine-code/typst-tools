const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRequire } = require("node:module");
const { CompositeDisposable, Disposable } = require("lumine");

describe("typst-tools observed file opening gestures", () => {
  let list, host, model, chooser, external, scratch, selectedPath, rootPath, items, leases;

  beforeEach(async () => {
    jasmine.useRealClock();
    jasmine.attachToDOM(lumine.workspace.getElement());
    scratch = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "typst-tools-observed-gestures-")),
    );
    selectedPath = path.join(scratch, "second.typ");
    rootPath = path.join(scratch, "root.typ");
    const firstPath = path.join(scratch, "first.typ");
    for (const filePath of [firstPath, selectedPath, rootPath])
      fs.writeFileSync(filePath, "observed source\n");
    const pack = await lumine.packages.activatePackage("typst-tools");
    const currentRequire = createRequire(path.join(pack.path, "package.json"));
    const ObservedList = currentRequire("./lib/observed-list");
    list = new ObservedList(pack.mainModule);
    items = [firstPath, selectedPath].map((filePath) => ({
      filePath,
      displayPath: path.basename(filePath),
      rootPath,
      rootDisplayPath: path.basename(rootPath),
      outputDisplayPath: "output.pdf",
    }));
    spyOn(list, "buildItems").and.callFake(() => items);
    chooser = (await lumine.packages.activatePackage("launcher")).mainModule;
    external = (await lumine.packages.activatePackage("open-external")).mainModule;
    spyOn(lumine.shell, "openPath").and.resolveTo("");
    spyOn(lumine.shell, "showItemInFolder").and.resolveTo();
    spyOn(lumine.application, "openWindow").and.resolveTo();
    leases = new CompositeDisposable();
    host = list.selectListHost;
    model = list.selectList;
    await host.show();
    await model.selectItemById(items[0].filePath);
  });

  afterEach(async () => {
    leases.dispose();
    await list.destroy();
    await lumine.packages.deactivatePackage("launcher");
    await lumine.packages.deactivatePackage("open-external");
    await lumine.packages.deactivatePackage("typst-tools");
    for (const pane of lumine.workspace.getPanes()) {
      for (const item of [...pane.getItems()]) {
        const itemPath = item.getPath?.() ?? item.getURI?.();
        if (itemPath?.startsWith(scratch + path.sep)) await pane.destroyItem(item);
      }
    }
    await lumine.fileWatchClient.settlePendingTeardown();
    const relative = path.relative(fs.realpathSync.native(os.tmpdir()), scratch);
    if (
      !relative ||
      path.isAbsolute(relative) ||
      relative === ".." ||
      relative.startsWith(".." + path.sep)
    )
      throw new Error("Observed fixture escaped its temporary root");
    await fs.promises.rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function rowFor(filePath) {
    const index = model.getDisplayedItems().findIndex((item) => item.filePath === filePath);
    return model.getElement().querySelectorAll('[role="option"]')[index];
  }

  it("selects the next filtered row when a refresh removes the selected file", async () => {
    items = [...items, { ...items[0], filePath: rootPath, displayPath: path.basename(rootPath) }];
    await list.update();
    await model.setQuery("typ");
    const [first, selected, next] = model.getFilteredItems();
    await model.selectItemById(selected.filePath);

    items = items.filter((item) => item.filePath !== selected.filePath);
    await list.update();

    expect(model.getFilteredItems()).toEqual([first, next]);
    expect(model.getSelectedItem()).toBe(next);
  });

  it("keeps the selection empty when the active filter has no results", async () => {
    await model.setQuery("no-such-observed-file-987654321");
    await expectAsync(list.update()).toBeResolved();
    expect(model.getSelectedItem()).toBeNull();
  });

  it("preserves a newer query while an observed source update settles", async () => {
    await model.setQuery("first");
    const updating = list.update();
    await model.clearQuery();
    await updating;
    expect(model.getQuery()).toBe("");
    expect(model.getSelectedItem()).toBe(items[0]);
  });

  it("owns failures from a refresh started by a file observer", async () => {
    await model.setQuery("first");
    spyOn(model, "matchInWorker").and.rejectWith(new Error("worker unavailable"));
    const unhandled = [];
    const onRejection = (event) => unhandled.push(event.reason?.message);
    window.addEventListener("unhandledrejection", onRejection);
    try {
      void list.update();
      await conditionPromise(() => model.getStatus()?.message === "worker unavailable");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
      await expectAsync(list.update()).toBeRejectedWithError("worker unavailable");
    } finally {
      window.removeEventListener("unhandledrejection", onRejection);
    }
  });

  function nextAction() {
    return new Promise((resolve) => {
      const lease = model.onDidFinishAction((result) => {
        lease.dispose();
        resolve(result);
      });
    });
  }

  async function click(modifiers = {}) {
    const finished = nextAction();
    rowFor(selectedPath)
      .querySelector(".primary-line")
      .dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...modifiers }),
      );
    const result = await finished;
    await flushMicrotasks();
    return result;
  }

  it("pushes Launcher for the clicked source file instead of its compile root", async () => {
    const pane = host.window.getEditorContainer().getActivePane();
    const result = await click({ altKey: true });
    expect(result.status).toBe("success");
    expect(result.command).toBe("typst-tools:open");
    const child = chooser.pickers.get(lumine.workspace.getMainWindow());
    expect(child.context.path).toBe(selectedPath);
    expect(child.context.path).not.toBe(rootPath);
    expect(child.context.window).toBe(host.window);
    expect(child.context.pane).toBe(pane);
    expect(child.host.isVisible()).toBe(true);
    expect(host.isVisible()).toBe(false);
    expect(lumine.workspace.getModalTrail()).toEqual(["Observed Files", "Open"]);
    expect(lumine.workspace.popModal()).toBe(true);
    await child.host.destroy();
    expect(host.isVisible()).toBe(true);
    expect(model.getSelectedItem().filePath).toBe(selectedPath);
  });

  it("opens the selected observed file through Alt-Enter", async () => {
    await model.selectItemById(selectedPath);
    const finished = nextAction();
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(event, "target", { value: model.getQueryEditor().getElement() });
    lumine.keymaps.handleKeyboardEvent(event);
    const result = await finished;
    expect(result.command).toBe("typst-tools:open");
    expect(chooser.pickers.get(host.window).context.path).toBe(selectedPath);
  });

  it("routes opening through the newest remaining Launcher service edge", async () => {
    const pane = host.window.getEditorContainer().getActivePane();
    const options = { path: selectedPath, pane };
    const first = jasmine.createSpyObj("first Launcher", ["open", "create"]);
    const replacement = jasmine.createSpyObj("replacement Launcher", ["open", "create"]);
    first.open.and.resolveTo();
    replacement.open.and.resolveTo();
    function provide(service) {
      const lease = lumine.packages.serviceHub.provide("launcher", "1.0.0", service);
      leases.add(lease);
      return lease;
    }

    const earlier = provide(first);
    provide(first);
    earlier.dispose();
    expect((await click({ altKey: true })).status).toBe("success");
    expect(first.open).toHaveBeenCalledOnceWith(options);

    const newer = provide(replacement);
    expect((await click({ altKey: true })).status).toBe("success");
    expect(replacement.open).toHaveBeenCalledOnceWith(options);
    expect(first.open).toHaveBeenCalledTimes(1);

    newer.dispose();
    expect((await click({ altKey: true })).status).toBe("success");
    expect(first.open.calls.allArgs()).toEqual([[options], [options]]);
    expect(chooser.pickers.size).toBe(0);
  });

  it("keeps the observed list visible when the Launcher service is unavailable", async () => {
    await lumine.packages.deactivatePackage("launcher");

    const result = await click({ altKey: true });
    expect(result.status).toBe("error");
    expect(result.error.message).toBe("The Launcher package is not available.");
    expect(host.isVisible()).toBe(true);
    expect(lumine.packages.isPackageActive("launcher")).toBe(false);
  });

  it("does not start an already cancelled path action", () => {
    const open = spyOn(chooser, "open");
    const openExternal = spyOn(external, "openExternal");
    const showInFolder = spyOn(external, "showInFolder");
    const controller = new AbortController();
    const reason = new Error("Opening cancelled");
    controller.abort(reason);

    for (const mode of ["choose-opener", "open-external", "show-in-folder"]) {
      expect(() =>
        list.performPathAction({ item: items[1], signal: controller.signal }, mode),
      ).toThrow(reason);
    }
    expect(open).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
    expect(showInFolder).not.toHaveBeenCalled();
  });

  for (const pending of [false, true])
    it("keeps ordinary clicks on the default opener with previews " + pending, async () => {
      lumine.config.set("core.allowPendingPaneItems", pending);
      const open = spyOn(lumine.workspace, "open").and.callThrough();
      const result = await click();
      expect(result.command).toBe("typst-tools:open-selected-file");
      expect(open.calls.mostRecent().args[0]).toBe(selectedPath);
      expect(open.calls.mostRecent().args[1].pending).toBe(pending);
      const editor = await open.calls.mostRecent().returnValue;
      expect(editor.getText()).toBe("observed source\n");
      expect(lumine.workspace.paneForItem(editor).getPendingItem() === editor).toBe(pending);
    });

  for (const [modifiers, method, command, shellMethod] of [
    [{ ctrlKey: true, altKey: true }, "openExternal", "open-external", "openPath"],
    [{ altKey: true, shiftKey: true }, "showInFolder", "show-in-folder", "showItemInFolder"],
  ])
    it(`runs ${command} handlers and platform fallback for the clicked file`, async () => {
      const workspaceOpen = spyOn(lumine.workspace, "open");
      const handler = jasmine.createSpy("declining external handler").and.resolveTo(undefined);
      leases.add(external.registerHandler({ priority: 100, [method]: handler }));

      const result = await click(modifiers);
      expect(result.status).toBe("success");
      expect(result.command).toBe("typst-tools:" + command);
      expect(handler).toHaveBeenCalledOnceWith(selectedPath);
      expect(lumine.shell[shellMethod]).toHaveBeenCalledOnceWith(selectedPath);
      expect(workspaceOpen).not.toHaveBeenCalled();
      expect(lumine.workspace.getPaneItems()).toEqual([]);
      expect(lumine.application.openWindow).not.toHaveBeenCalled();
    });

  it("uses the last live Open External edge and reports when none is available", async () => {
    await lumine.packages.deactivatePackage("open-external");
    const workspaceOpen = spyOn(lumine.workspace, "open");
    function fakeProvider(name) {
      return {
        ...jasmine.createSpyObj(name, ["openExternal", "showInFolder"]),
        registerHandler: () => new Disposable(),
      };
    }

    function provide(service) {
      const lease = lumine.packages.serviceHub.provide("open-external", "1.0.0", service);
      leases.add(lease);
      return lease;
    }

    const first = fakeProvider("first Open External provider");
    const replacement = fakeProvider("replacement Open External provider");
    const retired = provide(first);
    const remaining = provide(first);
    const newest = provide(replacement);
    retired.dispose();
    await model.setKeepOpen(true);
    expect((await click({ ctrlKey: true, altKey: true })).status).toBe("success");
    expect(replacement.openExternal).toHaveBeenCalledOnceWith(selectedPath);
    expect(first.openExternal).not.toHaveBeenCalled();

    newest.dispose();
    expect((await click({ altKey: true, shiftKey: true })).status).toBe("success");
    expect(first.showInFolder).toHaveBeenCalledOnceWith(selectedPath);
    expect(replacement.showInFolder).not.toHaveBeenCalled();

    remaining.dispose();
    await model.setKeepOpen(false);
    const result = await click({ ctrlKey: true, altKey: true });
    expect(result.status).toBe("error");
    expect(result.error.message).toBe("The Open External service is not available.");
    expect(host.isVisible()).toBe(true);
    expect(lumine.packages.isPackageActive("open-external")).toBe(false);
    expect(workspaceOpen).not.toHaveBeenCalled();
    expect(lumine.shell.openPath).not.toHaveBeenCalled();
    expect(lumine.shell.showItemInFolder).not.toHaveBeenCalled();
  });

  it("retains native error state and the picker when a system action fails", async () => {
    spyOn(external, "showInFolder").and.rejectWith(new Error("Reveal failed"));
    const result = await click({ altKey: true, shiftKey: true });
    expect(result.status).toBe("error");
    expect(model.getStatus()).toEqual({ type: "error", message: "Reveal failed" });
    expect(host.isVisible()).toBe(true);
  });

  it("leaves missing-file handling to the Open External provider", async () => {
    fs.unlinkSync(selectedPath);
    const handler = jasmine.createSpy("declining external handler");
    const warn = spyOn(lumine.notifications, "addWarning");
    leases.add(external.registerHandler({ priority: 100, openExternal: handler }));

    expect((await click({ ctrlKey: true, altKey: true })).status).toBe("success");
    expect(handler).toHaveBeenCalledOnceWith(selectedPath);
    expect(warn).toHaveBeenCalledOnceWith("Cannot open a path that is gone", {
      detail: selectedPath,
    });
    expect(lumine.shell.openPath).not.toHaveBeenCalled();
  });

  it("ignores clicks on a row retired by filtering", async () => {
    const retired = rowFor(selectedPath);
    await model.setQuery("first");
    const event = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      button: 0,
      altKey: true,
    });
    retired.querySelector(".primary-line").dispatchEvent(event);
    await flushMicrotasks();
    expect(event.defaultPrevented).toBe(false);
    expect(chooser.pickers.size).toBe(0);
  });

  it("binds the standard local Enter variants and advertises no F12 aliases", () => {
    const input = model.getQueryEditor().getElement();
    for (const [key, command] of [
      ["alt-enter", "open"],
      ["ctrl-alt-enter", "open-external"],
      ["alt-shift-enter", "show-in-folder"],
    ])
      expect(lumine.keymaps.findKeyBindings({ target: input, keystrokes: key })[0]?.command).toBe(
        "typst-tools:" + command,
      );
    const actions = model.getAvailableActions();
    for (const command of ["open-external", "show-in-folder"]) {
      expect(
        actions
          .find((action) => action.command === "typst-tools:" + command)
          .keystrokes.some((key) => key.includes("f12")),
      ).toBe(false);
    }
  });

  for (const ctrlKey of [false, true])
    it(
      "uses " + (ctrlKey ? "Ctrl-Shift-click" : "Shift-click") + " only to select the clicked row",
      async () => {
        const open = spyOn(lumine.workspace, "open").and.callThrough();
        const actions = jasmine.createSpy("finished action");
        const lease = model.onDidFinishAction(actions);
        const event = new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          button: 0,
          shiftKey: true,
          ctrlKey,
        });
        rowFor(selectedPath).querySelector(".primary-line").dispatchEvent(event);
        await flushMicrotasks();
        lease.dispose();
        expect(model.getSelectedItem().filePath).toBe(selectedPath);
        expect(event.defaultPrevented).toBe(true);
        expect(actions).not.toHaveBeenCalled();
        expect(host.isVisible()).toBe(true);
        expect(lumine.application.openWindow).not.toHaveBeenCalled();
        expect(chooser.pickers.size).toBe(0);
        expect(open).not.toHaveBeenCalled();
        expect(lumine.shell.openPath).not.toHaveBeenCalled();
        expect(lumine.shell.showItemInFolder).not.toHaveBeenCalled();
      },
    );

  it("exposes no Open Pending command or obsolete Enter alias", () => {
    const input = model.getQueryEditor().getElement();
    expect(
      lumine.commands
        .findCommands({ target: input })
        .some(({ name }) => name === "typst-tools:open-pending"),
    ).toBe(false);
    for (const keystrokes of ["shift-enter", "ctrl-shift-enter"]) {
      expect(
        lumine.keymaps
          .findKeyBindings({ target: input, keystrokes })
          .some((binding) => binding.command.startsWith("typst-tools:")),
      ).toBe(false);
    }
  });
});
