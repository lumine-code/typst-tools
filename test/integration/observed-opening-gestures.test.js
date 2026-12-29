const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRequire } = require("node:module");
const { CompositeDisposable, Disposable } = require("lumine");

describe("typst-tools observed file opening gestures", () => {
  let list, host, model, chooser, external, scratch, selectedPath, rootPath, items, leases;

  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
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
    t.mock.method(list, "buildItems", () => items);
    chooser = (await lumine.packages.activatePackage("launcher")).mainModule;
    external = (await lumine.packages.activatePackage("open-external")).mainModule;
    t.mock.method(lumine.shell, "openPath", async () => "");
    t.mock.method(lumine.shell, "showItemInFolder", async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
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

  it("keeps the selected document while applying and withdrawing project order", async () => {
    const sorting = lumine.packages.serviceHub.provide("tree-view.sorting", "1.1.0", {
      onDidChange: () => new Disposable(),
      sortProjectPaths: async (records, { getPath }) => {
        assert.equal(getPath(records[1]), selectedPath);
        return records.toReversed();
      },
    });
    leases.add(sorting);
    await list.update();
    assert.deepEqual(model.getItems(), items.toReversed());
    assert.equal(model.getSelectedItem().filePath, items[0].filePath);
    sorting.dispose();
    await list.update();
    assert.deepEqual(model.getItems(), items);
  });

  it("selects the next filtered row when a refresh removes the selected file", async () => {
    items = [...items, { ...items[0], filePath: rootPath, displayPath: path.basename(rootPath) }];
    await list.update();
    await model.setQuery("typ");
    const [first, selected, next] = model.getFilteredItems();
    await model.selectItemById(selected.filePath);

    items = items.filter((item) => item.filePath !== selected.filePath);
    await list.update();

    assert.deepEqual(model.getFilteredItems(), [first, next]);
    assert.equal(model.getSelectedItem(), next);
  });

  it("keeps the selection empty when the active filter has no results", async () => {
    await model.setQuery("no-such-observed-file-987654321");
    await assert.doesNotReject(list.update());
    assert.equal(model.getSelectedItem(), null);
  });

  it("preserves a newer query while an observed source update settles", async () => {
    await model.setQuery("first");
    const updating = list.update();
    await model.clearQuery();
    await updating;
    assert.equal(model.getQuery(), "");
    assert.equal(model.getSelectedItem(), items[0]);
  });

  it("owns failures from a refresh started by a file observer", async (t) => {
    await model.setQuery("first");
    t.mock.method(
      model,
      "matchInWorker",
      (
        (error) => () =>
          Promise.reject(error)
      )(new Error("worker unavailable")),
    );
    const unhandled = [];
    const onRejection = (event) => unhandled.push(event.reason?.message);
    window.addEventListener("unhandledrejection", onRejection);
    try {
      void list.update();
      await conditionPromise(() => model.getStatus()?.message === "worker unavailable");
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(unhandled, []);
      await assert.rejects(
        list.update(),
        (error) => error instanceof Error && error.message === "worker unavailable",
      );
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
    assert.equal(result.status, "success");
    assert.equal(result.command, "typst-tools:open");
    const child = chooser.pickers.get(lumine.workspace.getMainWindow());
    assert.equal(child.context.path, selectedPath);
    assert.notEqual(child.context.path, rootPath);
    assert.equal(child.context.window, host.window);
    assert.equal(child.context.pane, pane);
    assert.equal(child.host.isVisible(), true);
    assert.equal(host.isVisible(), false);
    assert.deepEqual(lumine.workspace.getModalTrail(), ["Observed Files", "Open"]);
    assert.equal(lumine.workspace.popModal(), true);
    await child.host.destroy();
    assert.equal(host.isVisible(), true);
    assert.equal(model.getSelectedItem().filePath, selectedPath);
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
    assert.equal(result.command, "typst-tools:open");
    assert.equal(chooser.pickers.get(host.window).context.path, selectedPath);
  });

  it("routes opening through the newest remaining Launcher service edge", async (t) => {
    const pane = host.window.getEditorContainer().getActivePane();
    const options = { path: selectedPath, pane };
    const first = { open: t.mock.fn(), create: t.mock.fn() };
    const replacement = { open: t.mock.fn(), create: t.mock.fn() };
    first.open.mock.mockImplementation(async () => {});
    replacement.open.mock.mockImplementation(async () => {});
    function provide(service) {
      const lease = lumine.packages.serviceHub.provide("launcher", "1.0.0", service);
      leases.add(lease);
      return lease;
    }

    const earlier = provide(first);
    provide(first);
    earlier.dispose();
    assert.equal((await click({ altKey: true })).status, "success");
    assert.deepEqual(globalThis.callArgs(first.open), [[options]]);

    const newer = provide(replacement);
    assert.equal((await click({ altKey: true })).status, "success");
    assert.deepEqual(globalThis.callArgs(replacement.open), [[options]]);
    assert.equal(first.open.mock.callCount(), 1);

    newer.dispose();
    assert.equal((await click({ altKey: true })).status, "success");
    assert.deepEqual(globalThis.callArgs(first.open), [[options], [options]]);
    assert.equal(chooser.pickers.size, 0);
  });

  it("keeps the observed list visible when the Launcher service is unavailable", async () => {
    await lumine.packages.deactivatePackage("launcher");

    const result = await click({ altKey: true });
    assert.equal(result.status, "error");
    assert.equal(result.error.message, "The Launcher package is not available.");
    assert.equal(host.isVisible(), true);
    assert.equal(lumine.packages.isPackageActive("launcher"), false);
  });

  it("does not start an already cancelled path action", (t) => {
    const open = t.mock.method(chooser, "open", () => {});
    const openExternal = t.mock.method(external, "openExternal", () => {});
    const showInFolder = t.mock.method(external, "showInFolder", () => {});
    const controller = new AbortController();
    const reason = new Error("Opening cancelled");
    controller.abort(reason);

    for (const mode of ["choose-opener", "open-external", "show-in-folder"]) {
      assert.throws(
        () => list.performPathAction({ item: items[1], signal: controller.signal }, mode),
        (
          (expected) => (error) =>
            isDeepStrictEqual(error, expected)
        )(reason),
      );
    }
    assert.equal(open.mock.callCount(), 0);
    assert.equal(openExternal.mock.callCount(), 0);
    assert.equal(showInFolder.mock.callCount(), 0);
  });

  for (const pending of [false, true])
    it("keeps ordinary clicks on the default opener with previews " + pending, async (t) => {
      lumine.config.set("core.allowPendingPaneItems", pending);
      const open = t.mock.method(lumine.workspace, "open");
      const result = await click();
      assert.equal(result.command, "typst-tools:open-selected-file");
      assert.equal(open.mock.calls.at(-1).arguments[0], selectedPath);
      assert.equal(open.mock.calls.at(-1).arguments[1].pending, pending);
      const editor = await open.mock.calls.at(-1).result;
      assert.equal(editor.getText(), "observed source\n");
      assert.equal(lumine.workspace.paneForItem(editor).getPendingItem() === editor, pending);
    });

  for (const [modifiers, method, command, shellMethod] of [
    [{ ctrlKey: true, altKey: true }, "openExternal", "open-external", "openPath"],
    [{ altKey: true, shiftKey: true }, "showInFolder", "show-in-folder", "showItemInFolder"],
  ])
    it(`runs ${command} handlers and platform fallback for the clicked file`, async (t) => {
      const workspaceOpen = t.mock.method(lumine.workspace, "open", () => {});
      const handler = t.mock.fn(async () => {});
      leases.add(external.registerHandler({ priority: 100, [method]: handler }));

      const result = await click(modifiers);
      assert.equal(result.status, "success");
      assert.equal(result.command, "typst-tools:" + command);
      assert.deepEqual(globalThis.callArgs(handler), [[selectedPath]]);
      assert.deepEqual(globalThis.callArgs(lumine.shell[shellMethod]), [[selectedPath]]);
      assert.equal(workspaceOpen.mock.callCount(), 0);
      assert.deepEqual(lumine.workspace.getPaneItems(), []);
      assert.equal(lumine.application.openWindow.mock.callCount(), 0);
    });

  it("uses the last live Open External edge and reports when none is available", async (t) => {
    await lumine.packages.deactivatePackage("open-external");
    const workspaceOpen = t.mock.method(lumine.workspace, "open", () => {});
    function fakeProvider() {
      return {
        openExternal: t.mock.fn(),
        showInFolder: t.mock.fn(),
        registerHandler: () => new Disposable(),
      };
    }

    function provide(service) {
      const lease = lumine.packages.serviceHub.provide("open-external", "1.0.0", service);
      leases.add(lease);
      return lease;
    }

    const first = fakeProvider();
    const replacement = fakeProvider();
    const retired = provide(first);
    const remaining = provide(first);
    const newest = provide(replacement);
    retired.dispose();
    await model.setKeepOpen(true);
    assert.equal((await click({ ctrlKey: true, altKey: true })).status, "success");
    assert.deepEqual(globalThis.callArgs(replacement.openExternal), [[selectedPath]]);
    assert.equal(first.openExternal.mock.callCount(), 0);

    newest.dispose();
    assert.equal((await click({ altKey: true, shiftKey: true })).status, "success");
    assert.deepEqual(globalThis.callArgs(first.showInFolder), [[selectedPath]]);
    assert.equal(replacement.showInFolder.mock.callCount(), 0);

    remaining.dispose();
    await model.setKeepOpen(false);
    const result = await click({ ctrlKey: true, altKey: true });
    assert.equal(result.status, "error");
    assert.equal(result.error.message, "The Open External service is not available.");
    assert.equal(host.isVisible(), true);
    assert.equal(lumine.packages.isPackageActive("open-external"), false);
    assert.equal(workspaceOpen.mock.callCount(), 0);
    assert.equal(lumine.shell.openPath.mock.callCount(), 0);
    assert.equal(lumine.shell.showItemInFolder.mock.callCount(), 0);
  });

  it("retains native error state and the picker when a system action fails", async (t) => {
    t.mock.method(
      external,
      "showInFolder",
      (
        (error) => () =>
          Promise.reject(error)
      )(new Error("Reveal failed")),
    );
    const result = await click({ altKey: true, shiftKey: true });
    assert.equal(result.status, "error");
    assert.deepEqual(model.getStatus(), { type: "error", message: "Reveal failed" });
    assert.equal(host.isVisible(), true);
  });

  it("leaves missing-file handling to the Open External provider", async (t) => {
    fs.unlinkSync(selectedPath);
    const handler = t.mock.fn();
    const warn = t.mock.method(lumine.notifications, "addWarning", () => {});
    leases.add(external.registerHandler({ priority: 100, openExternal: handler }));

    assert.equal((await click({ ctrlKey: true, altKey: true })).status, "success");
    assert.deepEqual(globalThis.callArgs(handler), [[selectedPath]]);
    assert.deepEqual(globalThis.callArgs(warn), [
      [
        "Cannot open a path that is gone",
        {
          detail: selectedPath,
        },
      ],
    ]);
    assert.equal(lumine.shell.openPath.mock.callCount(), 0);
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
    assert.equal(event.defaultPrevented, false);
    assert.equal(chooser.pickers.size, 0);
  });

  it("binds the standard local Enter variants and advertises no F12 aliases", () => {
    const input = model.getQueryEditor().getElement();
    for (const [key, command] of [
      ["alt-enter", "open"],
      ["ctrl-alt-enter", "open-external"],
      ["alt-shift-enter", "show-in-folder"],
    ])
      assert.equal(
        lumine.keymaps.findKeyBindings({ target: input, keystrokes: key })[0]?.command,
        "typst-tools:" + command,
      );
    const actions = model.getAvailableActions();
    for (const command of ["open-external", "show-in-folder"]) {
      assert.equal(
        actions
          .find((action) => action.command === "typst-tools:" + command)
          .keystrokes.some((key) => key.includes("f12")),
        false,
      );
    }
  });

  for (const ctrlKey of [false, true])
    it(
      "uses " + (ctrlKey ? "Ctrl-Shift-click" : "Shift-click") + " only to select the clicked row",
      async (t) => {
        const open = t.mock.method(lumine.workspace, "open");
        const actions = t.mock.fn();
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
        assert.equal(model.getSelectedItem().filePath, selectedPath);
        assert.equal(event.defaultPrevented, true);
        assert.equal(actions.mock.callCount(), 0);
        assert.equal(host.isVisible(), true);
        assert.equal(lumine.application.openWindow.mock.callCount(), 0);
        assert.equal(chooser.pickers.size, 0);
        assert.equal(open.mock.callCount(), 0);
        assert.equal(lumine.shell.openPath.mock.callCount(), 0);
        assert.equal(lumine.shell.showItemInFolder.mock.callCount(), 0);
      },
    );

  it("exposes no Open Pending command or obsolete Enter alias", () => {
    const input = model.getQueryEditor().getElement();
    assert.equal(
      lumine.commands
        .findCommands({ target: input })
        .some(({ name }) => name === "typst-tools:open-pending"),
      false,
    );
    for (const keystrokes of ["shift-enter", "ctrl-shift-enter"]) {
      assert.equal(
        lumine.keymaps
          .findKeyBindings({ target: input, keystrokes })
          .some((binding) => binding.command.startsWith("typst-tools:")),
        false,
      );
    }
  });

  it("uses the previous launcher and opener before withdrawal callbacks finish", () => {
    const main = lumine.packages.getActivePackage("typst-tools").mainModule;
    for (const [name, callback, read] of [
      ["launcher", main.consumeLauncher, () => main.getLauncher()],
      ["open-external", main.consumeOpenExternal, () => main.getOpenExternal()],
    ]) {
      const hub = new lumine.packages.serviceHub.constructor();
      const previous = read();
      const service = {};
      let observed;
      try {
        hub.consume(name, "^1", () => ({
          dispose() {
            observed = read();
          },
        }));
        hub.consume(name, "^1", callback.bind(main));
        const latest = hub.provide(name, "1.0.0", service);
        assert.equal(read(), service);
        latest.dispose();
        assert.equal(observed, previous);
      } finally {
        hub.clear();
      }
    }
  });
});
