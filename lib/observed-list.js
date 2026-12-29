const { getOutputPath } = require("./utils");

module.exports = class ObservedFilesList {
  constructor(mainModule) {
    this.mainModule = mainModule;
    this.window = lumine.workspace.getFocusedWindow() ?? lumine.workspace.getMainWindow();
    this.items = [];

    this.selectListHost = lumine.workspace.addSelectList(
      {
        emptyMessage: "No files observed for compile-on-save",
        getItemId: (item) => item.filePath,
        source: { mode: "snapshot", load: ({ signal }) => this.loadSource(signal) },
        search: { getFilterText: (item) => item.displayPath },
        renderItem: (item, { filterKey, highlight }) => {
          return {
            primary: highlight(filterKey),
            secondary: `Output: ${item.outputDisplayPath}`,
            didRender: (element) => {
              return lumine.icons.applyTo(
                element.querySelector(".primary-line"),
                {
                  path: item.filePath,
                  context: "typst-tools-observed-files",
                  hints: { directory: false },
                },
                { setData: false },
              );
            },
          };
        },
        commands: {
          "typst-tools:open-selected-file": {
            description: "Open the selected observed file, reusing its pane if it is already open.",
            didDispatch: (event) => this.openSelectedFile(event.detail.item),
          },
          "typst-tools:open": {
            description: "Choose how and where to open the selected observed file.",
            didDispatch: (event) => this.performPathAction(event.detail, "choose-opener"),
          },
          "typst-tools:open-external": {
            description: "Open the observed file in the configured external application.",
            didDispatch: (event) => this.performPathAction(event.detail, "open-external"),
          },
          "typst-tools:show-in-folder": {
            description: "Reveal the observed file in the system file manager.",
            didDispatch: (event) => this.performPathAction(event.detail, "show-in-folder"),
          },
          "typst-tools:unobserve-selected-file": {
            description: "Stop compiling the selected file on save and drop it from this list.",
            didDispatch: ({ detail }) => this.unobserveSelectedFile(detail.item, detail),
          },
        },
        actions: [
          {
            command: "typst-tools:open-selected-file",
            context: "item",
            primary: true,
            group: "File",
            disposition: "close",
            dispatch: "local",
          },
          {
            command: "typst-tools:open",
            context: "item",
            group: "File",
            disposition: "push",
            dispatch: "local",
          },
          {
            command: "typst-tools:open-external",
            context: "item",
            group: "File",
            disposition: "close",
            dispatch: "local",
          },
          {
            command: "typst-tools:show-in-folder",
            context: "item",
            group: "File",
            disposition: "close",
            dispatch: "local",
          },
          {
            command: "typst-tools:unobserve-selected-file",
            context: "item",
            group: "File",
            disposition: "stay",
            dispatch: "local",
          },
          {
            command: "typst-tools:clear-all-observed-files",
            context: "dialog",
            when: () => this.items.length > 0,
            group: "All Files",
            tone: "danger",
            disposition: "stay",
            dispatch: "workspace",
          },
        ],
      },
      {
        window: this.window,
        className: "typst-tools-observed-files-list",
        crumb: "Observed Files",
      },
    );
    this.selectList = this.selectListHost.getModel();
  }

  buildItems() {
    return this.mainModule.getCompileOnSaveFiles().map((filePath) => {
      const outputPath = getOutputPath(filePath);
      return {
        filePath,
        outputPath,
        displayPath: this.displayPath(filePath),
        outputDisplayPath: this.displayPath(outputPath),
      };
    });
  }

  displayPath(filePath) {
    const [projectPath, relativePath] = lumine.project.relativizePath(filePath);
    if (projectPath && relativePath) {
      return relativePath;
    }
    return filePath;
  }

  loadItems() {
    this.items = this.buildItems();
    return this.items;
  }

  async loadSource(signal) {
    const items = this.loadItems();
    const sorting = this.mainModule.sorting?.current;
    const ordered =
      sorting && items.length > 1
        ? await sorting.sortProjectPaths(items, { getPath: (item) => item.filePath, signal })
        : items;
    return { items: ordered, itemUpdateOptions: { selection: { mode: "preserve-position" } } };
  }

  refreshOrder() {
    if (this.selectListHost.isVisible()) void this.selectList.reload();
  }

  update() {
    if (this.mainModule.sorting?.current || this.selectList.isLoading())
      return this.selectList.reload();
    try {
      return this.selectList.setItems(this.loadItems(), {
        selection: { mode: "preserve-position" },
      });
    } catch (error) {
      return Promise.reject(error);
    }
  }

  openSelectedFile(item = null) {
    item ??= this.selectList.getSelectedItem();
    if (!item) {
      return;
    }

    return lumine.workspace.open(item.filePath, {
      pane: this.window.getEditorContainer().getActivePane(),
      pending: lumine.config.get("core.allowPendingPaneItems"),
      searchAllPanes: true,
    });
  }

  performPathAction(context, mode) {
    const filePath = (context.item ?? this.selectList.getSelectedItem())?.filePath;
    if (!filePath) return;
    context.signal?.throwIfAborted();
    if (mode === "choose-opener") {
      const launcher = this.mainModule.getLauncher();
      if (!launcher) throw new Error("The Launcher package is not available.");
      return launcher.open({
        path: filePath,
        pane: this.window.getEditorContainer().getActivePane(),
      });
    }
    const external = this.mainModule.getOpenExternal();
    if (!external) throw new Error("The Open External service is not available.");
    return mode === "open-external"
      ? external.openExternal(filePath)
      : external.showInFolder(filePath);
  }

  async unobserveSelectedFile(item = this.selectList.getSelectedItem(), context) {
    if (!item) {
      return;
    }

    this.mainModule.setCompileOnSaveForFile(item.filePath, false);

    await this.update();
    if (this.items.length === 0) {
      this.selectList.requestDisposition("close", { context });
    }
  }

  show() {
    return this.selectListHost.show();
  }

  toggle() {
    return this.selectListHost.toggle();
  }

  destroy() {
    return this.selectListHost.destroy();
  }
};
