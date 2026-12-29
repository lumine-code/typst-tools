const { CompositeDisposable, Disposable, Emitter, ServiceSelection } = require("lumine");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const path = require("path");
const fs = require("fs");
const { getOutputPath } = require("./utils");

const PACKAGE_NAME = "typst-tools";
const PATH_LOOKUP_TIMEOUT_MS = 3000;
const FONT_LIST_TIMEOUT_MS = 10000;
const exec = promisify(execFile);

const isTypstPath = (filePath) => typeof filePath === "string" && /\.typ$/i.test(filePath);

function normalizePathForTypst(filePath) {
  const normalizedPath = path.normalize(filePath);
  return process.platform === "win32" ? normalizedPath.toLowerCase() : normalizedPath;
}

function clearPendingPreview(editor) {
  if (!editor) return;
  const pane = lumine.workspace.paneForItem(editor);
  if (pane?.getPendingItem() === editor) pane.clearPendingItem();
}

function log(...args) {
  if (lumine.config.get(`${PACKAGE_NAME}.debug`)) {
    console.log(`[${PACKAGE_NAME}]`, ...args);
  }
}

function owns(main, owner) {
  return !!owner && main.active && main.owner === owner && !owner.retired;
}

function latest(edges) {
  return Array.from(edges).at(-1) ?? null;
}

async function pathExists(filePath, signal) {
  const exists = await fs.promises.access(filePath).then(
    () => true,
    () => false,
  );
  signal?.throwIfAborted();
  return exists;
}

async function scanWindowsPath(command, signal) {
  const directories =
    command === path.basename(command)
      ? [process.cwd(), ...(process.env.PATH || "").split(path.delimiter).filter(Boolean)]
      : [""];
  const extensions = path.extname(command)
    ? [""]
    : (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(path.delimiter).filter(Boolean);
  for (const directory of directories) {
    const location = directory.replace(/^"(.*)"$/, "$1");
    for (const extension of extensions) {
      signal.throwIfAborted();
      const candidate = path.resolve(location, command + extension);
      const stat = await fs.promises.stat(candidate).catch(() => null);
      signal.throwIfAborted();
      if (stat?.isFile()) return candidate;
    }
  }
  return null;
}

async function findWindowsExecutable(command, signal) {
  const timeout = AbortSignal.timeout(PATH_LOOKUP_TIMEOUT_MS);
  const lookup = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const interrupted = Promise.withResolvers();
  const stop = () => interrupted.reject(lookup.reason);
  lookup.throwIfAborted();
  lookup.addEventListener("abort", stop, { once: true });
  try {
    // where.exe scans every PATH entry. Stop as soon as the first executable
    // is found, even when a later directory is slow or unavailable.
    return await Promise.race([scanWindowsPath(command, lookup), interrupted.promise]);
  } catch (error) {
    signal?.throwIfAborted();
    if (timeout.aborted) throw new Error("Timed out while locating Typst.", { cause: error });
    throw error;
  } finally {
    lookup.removeEventListener("abort", stop);
  }
}

async function runExecutable(executable, args, { signal, timeout }) {
  signal?.throwIfAborted();
  const pending = exec(executable, args, { timeout, killSignal: "SIGKILL", windowsHide: true });
  // execFile's killSignal applies to its timeout. AbortSignal otherwise uses SIGTERM.
  const abort = () => {
    pending.child.stdout?.destroy();
    pending.child.stderr?.destroy();
    pending.child.kill("SIGKILL");
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    return await pending;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

/**
 * Typst Tools Package
 * Provides Typst compilation, compile-on-save, PDF viewing, and error parsing.
 */
module.exports = {
  provideBackgroundTips() {
    return {
      packageName: "typst-tools",
      tips: [
        "You can compile the Typst document you are editing with {{ 'typst-tools:compile' | keystroke }}",
      ],
    };
  },

  subscriptions: null,
  observedFilesList: null,
  build: null,
  pendingPdfOpens: null,
  active: false,

  /**
   * Activates the package and registers Typst commands.
   */
  activate() {
    this.active = true;
    this.subscriptions = new CompositeDisposable();
    const refreshOrder = () => {
      this.observedFilesList?.refreshOrder();
    };
    let orderSubscription;
    this.sorting = new ServiceSelection({
      onDidChange(service) {
        orderSubscription?.dispose();
        orderSubscription = service?.onDidChange(refreshOrder, { project: true });
        refreshOrder();
      },
    });
    this.subscriptions.add(this.sorting, new Disposable(() => orderSubscription?.dispose()));
    this.build = null;
    this.observedFilesList = null;
    this.pendingPdfOpens = new Map();
    this.owner = {
      subscriptions: this.subscriptions,
      pdfEmitter: new Emitter(),
      buildEdges: new Set(),
      buildRecords: new Map(),
      launchers: new ServiceSelection(),
      externalOpeners: new ServiceSelection(),
      compilerVersions: new Map(),
      compileRequests: new Map(),
      diagnosticInputs: new Map(),
      fontListRequest: null,
      installations: new Map(),
      retired: false,
    };
    this.subscriptions.add(this.owner.pdfEmitter, this.owner.launchers, this.owner.externalOpeners);

    // Register commands
    this.subscriptions.add(
      // These workspace operations deliberately resolve the current document
      // while another surface has focus. Editor shortcuts keep their grammar
      // scope, and handlers guard the saved Typst source they operate on.
      lumine.commands.add("lumine-workspace", {
        "typst-tools:compile": {
          description: "Build this Typst document once.",
          isAvailable: (event) => this.isCommandAvailable(event, "compile"),
          didDispatch: (event) => this.compile(event),
        },
        "typst-tools:split-pdf-source": {
          description: "Open the PDF or its source in the adjacent pane.",
          isAvailable: (event) => this.isCommandAvailable(event),
          didDispatch: (event) => this.splitPdfSource(event),
        },
        "typst-tools:stop-and-clear-diagnostics": {
          description: "Stop this document's build and clear its diagnostics.",
          isAvailable: (event) => this.isCommandAvailable(event, "stop"),
          didDispatch: (event) => this.stopAndClearDiagnostics(event),
        },
        "typst-tools:toggle-compile-on-save": {
          description: "Build this document again whenever it is saved.",
          checked: (event) => {
            const { filePath } = this.documentContext(event);
            return Boolean(filePath && this.isCompileOnSaveEnabledForFile(filePath));
          },
          isAvailable: (event) => Boolean(this.build) && this.isCommandAvailable(event),
          didDispatch: (event) => this.toggleCompileOnSave(event),
        },
        "typst-tools:open-pdf": {
          description: "Open the built PDF in the editor's own viewer.",
          isAvailable: (event) => this.isCommandAvailable(event),
          didDispatch: (event) => this.openPdf(event),
        },
        "typst-tools:interrupt": {
          description: "Stop the build of this document.",
          isAvailable: (event) => this.isCommandAvailable(event, "interrupt"),
          didDispatch: (event) => this.interrupt(event),
        },
        "typst-tools:interrupt-all": {
          description: "Stop every build now running.",
          isAvailable: () => this.getJobs(true).length > 0,
          didDispatch: () => this.interruptAll(),
        },
        "typst-tools:clean-linter": {
          description: "Drop the messages the last build reported.",
          isAvailable: () => this.getMessages().length > 0,
          didDispatch: () => this.cleanLinter(),
        },
        "typst-tools:list-fonts": {
          description: "List the fonts this Typst installation can use.",
          didDispatch: () => this.listFonts(),
        },
        "typst-tools:install-typst": {
          description: "Download the Typst binary the package needs.",
          didDispatch: () => this.installTypst(),
        },
        "typst-tools:observed-files": {
          description: "List the files being built on save, and stop any of them.",
          didDispatch: () => this.showObservedFiles(),
        },
        "typst-tools:clear-all-observed-files": {
          description: "Stop building every file that was set to build on save.",
          isAvailable: () => this.getCompileOnSaveFiles().length > 0,
          didDispatch: () => this.clearCompileOnSaveFiles(),
        },
      }),
    );
  },

  /**
   * Deactivates the package and cleans up resources.
   */
  deactivate() {
    const owner = this.owner;
    this.owner = null;
    this.active = false;
    this.build = null;
    if (owner) {
      owner.retired = true;
      owner.fontListRequest?.abort();
      for (const request of owner.installations.keys()) request.abort();
    }
    this.clearPendingPdfOpens();
    this.subscriptions?.dispose();
    this.observedFilesList?.destroy();
    this.subscriptions = this.observedFilesList = null;
    owner?.buildEdges.clear();
    owner?.buildRecords.clear();
    // Package replacement waits for every attempt to release the package
    // directory, including aborted extractions still draining their processes.
    if (owner?.installations.size) return Promise.allSettled(owner.installations.values());
  },

  // ============================================
  // SERVICE METHODS
  // ============================================

  consumeTreeViewSorting(service, delivery) {
    return this.sorting?.add(service, delivery) ?? new Disposable();
  },

  consumeLauncher(service, delivery) {
    return this.owner?.launchers.add(service, delivery) ?? new Disposable();
  },

  getLauncher() {
    return this.owner?.launchers.current;
  },

  consumeOpenExternal(service, delivery) {
    return this.owner?.externalOpeners.add(service, delivery) ?? new Disposable();
  },

  getOpenExternal() {
    return this.owner?.externalOpeners.current;
  },

  consumeTasks(service) {
    const owner = this.owner;
    if (!owns(this, owner)) return new Disposable();
    let record = owner.buildRecords.get(service);
    if (!record) {
      record = { service, references: 0, subscriptions: new CompositeDisposable() };
      owner.buildRecords.set(service, record);
      const current = () =>
        owns(this, owner) &&
        this.build === service &&
        [...owner.buildEdges].some((edge) => edge.record === record);
      const refresh = () => {
        if (!current()) return;
        lumine.commands.invalidateAvailability();
        this.observedFilesList?.update();
      };
      record.subscriptions.add(
        service.registerProvider(this.createBuildProvider(service)),
        service.onDidChangeJob((job) => {
          if (job.providerId !== PACKAGE_NAME) return;
          refresh();
          if (current()) owner.pdfEmitter.emit("builds");
        }),
        service.onDidFinishJob((job) => {
          if (job.providerId === PACKAGE_NAME) refresh();
        }),
        service.onDidChangeObserved((event) => {
          if (event.providerId !== PACKAGE_NAME) return;
          refresh();
          if (current()) owner.pdfEmitter.emit("builds");
        }),
        service.onDidChangeArtifactTargets(({ artifactPath }) => {
          if (current() && /\.pdf$/i.test(artifactPath))
            owner.pdfEmitter.emit("sources", { pdfPath: artifactPath });
        }),
      );
      if (!owns(this, owner)) {
        record.subscriptions.dispose();
        return new Disposable();
      }
    }
    record.references++;
    const edge = { record };
    owner.buildEdges.add(edge);
    const lease = new Disposable(() => {
      if (!owner.buildEdges.delete(edge)) return;
      owner.subscriptions.remove(lease);
      if (--record.references === 0) {
        owner.buildRecords.delete(service);
        record.subscriptions.dispose();
      }
      if (owns(this, owner)) this.refreshBuildService(owner);
    });
    owner.subscriptions.add(lease);
    this.refreshBuildService(owner);
    return lease;
  },

  refreshBuildService(owner) {
    if (!owns(this, owner)) return;
    const service = latest(owner.buildEdges)?.record.service ?? null;
    const changed = this.build !== service;
    if (changed) this.clearPendingPdfOpens();
    this.build = service;
    this.observedFilesList?.update();
    lumine.commands.invalidateAvailability();
    if (changed) {
      owner.pdfEmitter.emit("sources", {});
      if (owns(this, owner)) owner.pdfEmitter.emit("builds");
    }
  },

  providePdfBuildProvider() {
    const owner = this.owner;
    if (!owns(this, owner)) return null;
    if (owner.pdfBuildProvider) return owner.pdfBuildProvider;
    const canBuild = (sourcePath) =>
      owns(this, owner) &&
      Boolean(this.build) &&
      isTypstPath(sourcePath) &&
      !sourcePath.includes("\0") &&
      !this.isBuilding(path.resolve(sourcePath));
    const canToggleCompileOnSave = (sourcePath) =>
      owns(this, owner) &&
      Boolean(this.build) &&
      isTypstPath(sourcePath) &&
      path.isAbsolute(sourcePath) &&
      !sourcePath.includes("\0");
    const isBuilding = (pdfPath) => {
      if (
        !owns(this, owner) ||
        !this.build ||
        typeof pdfPath !== "string" ||
        pdfPath.includes("\0") ||
        !/\.pdf$/i.test(pdfPath)
      )
        return false;
      const key = normalizePathForTypst(path.resolve(pdfPath));
      return this.getJobs(true).some((job) =>
        job.artifacts?.some(
          (artifact) =>
            artifact.kind === "pdf" && normalizePathForTypst(path.resolve(artifact.path)) === key,
        ),
      );
    };
    owner.pdfBuildProvider = {
      id: PACKAGE_NAME,
      name: "Typst",
      resolveSource: (pdfPath, options = {}) => this.resolvePdfSource(owner, pdfPath, options),
      canBuild,
      build: (sourcePath) =>
        canBuild(sourcePath) ? this.runCompilation(path.resolve(sourcePath)) || null : null,
      canToggleCompileOnSave,
      isCompileOnSaveEnabled: (sourcePath) =>
        canToggleCompileOnSave(sourcePath) && this.isCompileOnSaveEnabledForFile(sourcePath),
      toggleCompileOnSave: (sourcePath) =>
        canToggleCompileOnSave(sourcePath) &&
        this.setCompileOnSaveForFile(sourcePath, !this.isCompileOnSaveEnabledForFile(sourcePath)),
      isBuilding,
      observeBuilding: (pdfPath, callback) => {
        if (!owns(this, owner)) {
          callback(false);
          return new Disposable();
        }
        let attachment;
        let last;
        const publish = (active) => {
          if (last === active) return;
          last = active;
          callback(active);
        };
        const attach = () => {
          const backend = this.build;
          if (attachment?.backend !== backend) {
            attachment?.lease?.dispose();
            const next = { backend, lease: null };
            attachment = next;
            next.lease = backend?.observeArtifactActivity?.(pdfPath, (active) => {
              if (owns(this, owner) && attachment === next) publish(active);
            });
          }
          if (!attachment?.lease) publish(isBuilding(pdfPath));
        };
        const changes = owner.pdfEmitter.on("builds", attach);
        attach();
        return new Disposable(() => {
          changes.dispose();
          const previous = attachment;
          attachment = null;
          previous?.lease?.dispose();
        });
      },
      onDidChangeBuilds: (callback) =>
        owns(this, owner) ? owner.pdfEmitter.on("builds", callback) : new Disposable(),
      onDidChangeSources: (callback) =>
        owns(this, owner) ? owner.pdfEmitter.on("sources", callback) : new Disposable(),
    };
    return owner.pdfBuildProvider;
  },

  async resolvePdfSource(owner, pdfPath, { signal, sourcePath } = {}) {
    if (!owns(this, owner)) return null;
    signal?.throwIfAborted();
    if (typeof pdfPath !== "string" || !/\.pdf$/i.test(pdfPath) || pdfPath.includes("\0"))
      return null;
    const backend = this.build;
    const output = path.resolve(pdfPath);
    const lookup = () =>
      backend?.findArtifactTarget
        ? backend.findArtifactTarget(output, { signal })
        : backend?.getArtifactTarget(output);
    const association = (await lookup()) ?? null;
    signal?.throwIfAborted();
    if (!owns(this, owner) || this.build !== backend) return null;
    if (association && association.providerId !== PACKAGE_NAME) return null;
    const candidates = association
      ? [association.filePath]
      : [sourcePath, output.replace(/\.pdf$/i, ".typ")];
    for (const candidate of candidates) {
      if (!isTypstPath(candidate) || candidate.includes("\0")) continue;
      const source = path.resolve(candidate);
      if (!association) {
        const format = lumine.config.get(`${PACKAGE_NAME}.outputFormat`) || "pdf";
        if (normalizePathForTypst(getOutputPath(source, format)) !== normalizePathForTypst(output))
          continue;
      }
      let exists = false;
      try {
        exists = (await fs.promises.stat(source)).isFile();
      } catch {
        /* A missing source is not a claim. */
      }
      signal?.throwIfAborted();
      if (!owns(this, owner) || this.build !== backend) return null;
      const current = (await lookup()) ?? null;
      signal?.throwIfAborted();
      if (!owns(this, owner) || this.build !== backend) return null;
      if (
        current?.providerId !== association?.providerId ||
        current?.filePath !== association?.filePath
      )
        return null;
      if (exists) return source;
    }
    return null;
  },

  createBuildProvider(service) {
    const owner = this.owner;
    const record = owner.buildRecords.get(service);
    const current = () =>
      owns(this, owner) && owner.buildRecords.get(service) === record && record.references > 0;
    return {
      id: PACKAGE_NAME,
      name: "Typst",
      supports: isTypstPath,
      describeExecution: ({ filePath }, signal) =>
        this.prepareBuild(filePath, signal, {
          dependencyReport: service.supportsExecutionRetirement === true,
        }),
      getExclusiveOutput: (filePath) => getOutputPath(filePath, "pdf"),
      getCommandOutputLocks: (plan) => require("./typst-target").commandOutputLocks(plan),
      getDiagnosticPaths: (filePath, plan) => this.getDiagnosticPaths(filePath, plan),
      prepare: async ({ filePath, reason, execution }, signal) => {
        signal.throwIfAborted();
        if (reason === "manual") {
          const editor = this.editorForPath(filePath);
          if (editor && editor.getFileState() !== "unmodified") await editor.save();
          signal.throwIfAborted();
        }
        const plan =
          execution ?? (await this.prepareBuild(filePath, signal, { dependencyReport: false }));
        const outputBefore = await require("./typst-target").prepareOutputs(plan);
        signal.throwIfAborted();
        return { ...plan, outputBefore };
      },
      retireExecution: ({ plan, execution }) => {
        const report = (plan ?? execution)?.dependencyPath;
        if (report) fs.rmSync(report, { force: true });
      },
      collectResult: async ({ job, filePath, stderr, code, error, plan }, signal) => {
        const { actualOutputs, readDependencyReport } = require("./typst-target");
        const Parser = require("./output-parser");
        const messages = new Parser().parse(stderr, filePath);
        if ((error || code !== 0) && !messages.some((message) => message.severity === "error"))
          messages.push({
            severity: "error",
            excerpt: error?.message ?? `Compilation failed (exit code ${code})`,
            location: {
              fullPath: filePath,
              position: { start: { row: 0, column: 0 }, end: { row: 0, column: 1 } },
            },
          });
        const report = await readDependencyReport(plan);
        signal.throwIfAborted();
        if (current() && report) this.rememberDiagnosticInputs(filePath, plan, report.inputs);
        const artifacts =
          code === 0 && !error && current()
            ? await actualOutputs(plan, filePath, report, signal)
            : [];
        const action = await this.createPdfTaskAction(job, service, current, signal, artifacts);
        return {
          artifacts,
          actions: action ? [action] : [],
          diagnostics: messages.map((message) => ({
            severity: message.severity,
            excerpt: message.excerpt,
            location: {
              file: message.location.fullPath,
              position: [
                [message.location.position.start.row, message.location.position.start.column],
                [message.location.position.end.row, message.location.position.end.column],
              ],
            },
          })),
        };
      },
    };
  },

  async createPdfTaskAction(job, service, current, signal, artifacts = job.artifacts) {
    signal?.throwIfAborted();
    if (!current()) return null;
    const artifact = artifacts.find((candidate) => candidate.kind === "pdf");
    if (!artifact) return null;
    const outputPath = artifact.path;
    const sourcePath = job.filePath;
    const file = await fs.promises.stat(outputPath).catch(() => null);
    signal?.throwIfAborted();
    if (!current() || !file?.isFile() || !(file.size > 0)) return null;
    return {
      id: "open-pdf",
      label: "Open PDF",
      description: "Open this execution's compiled PDF.",
      run: (execution, actionSignal) =>
        execution === job &&
        this.openTaskPdf({ job, outputPath, sourcePath, service, current }, actionSignal),
    };
  },

  async openTaskPdf({ job, outputPath, sourcePath, service, current }, signal) {
    const available = () => current() && !signal?.aborted && job.state === "passed";
    if (!available()) return false;
    let file;
    try {
      file = await fs.promises.stat(outputPath);
    } catch (error) {
      if (!available()) return false;
      throw new Error(`Compiled PDF is unavailable: ${outputPath}`, { cause: error });
    }
    if (!available()) return false;
    if (!file.isFile() || !(file.size > 0))
      throw new Error(`Compiled PDF is unavailable: ${outputPath}`);
    try {
      const item = await this.openPdfOutput(outputPath, sourcePath, service, signal);
      return available() && Boolean(item);
    } catch (error) {
      if (!available()) return false;
      throw error;
    }
  },

  ensureObservedFilesList() {
    if (!this.observedFilesList) {
      const ObservedFilesList = require("./observed-list");
      this.observedFilesList = new ObservedFilesList(this);
    }
    return this.observedFilesList;
  },

  documentContext(event) {
    const context =
      event?.context ?? (event?.target && lumine.workspace.resolveCommandContext(event));
    const editor = context ? context.embeddedEditor : lumine.workspace.getActiveTextEditor();
    const item = context ? context.documentItem : lumine.workspace.getCenter().getActivePaneItem();
    const itemPath = item?.getPath?.() ?? item?.filePath;
    const pdf = Boolean(itemPath && /\.pdf$/i.test(itemPath));
    if (!pdf) return { context, editor, filePath: editor?.getPath(), pdf, pdfPath: null };
    const canVerify = typeof item.getResolvedBuildTarget === "function";
    const target = canVerify
      ? item.getResolvedBuildTarget()
      : (this.build?.getArtifactTarget?.(itemPath) ?? item.getBuildTarget?.());
    const filePath = target
      ? target.providerId === PACKAGE_NAME
        ? target.filePath
        : null
      : canVerify
        ? null
        : itemPath.replace(/\.pdf$/i, ".typ");
    return { context, editor: null, filePath, pdf, pdfPath: itemPath };
  },

  editorForPath(filePath, context) {
    return lumine.workspace.getTextEditorForPath(filePath, {
      pane: context?.documentPane,
      window: context?.window,
      resolveSymlinks: true,
    });
  },

  getDiagnosticPaths(filePath, plan) {
    const root = path.resolve(plan?.typstRoot ?? path.dirname(filePath));
    const cached = this.owner?.diagnosticInputs.get(normalizePathForTypst(filePath));
    const inputs = cached?.root === normalizePathForTypst(root) ? cached.inputs : [];
    return require("./diagnostic-inputs")(filePath, root, inputs);
  },

  rememberDiagnosticInputs(filePath, plan, inputs) {
    const root = path.resolve(plan?.typstRoot ?? path.dirname(filePath));
    this.owner?.diagnosticInputs.set(normalizePathForTypst(filePath), {
      root: normalizePathForTypst(root),
      inputs,
    });
  },

  isCommandAvailable(event, kind) {
    const { filePath } = this.documentContext(event);
    if (!isTypstPath(filePath)) return false;
    const running = this.isBuilding(filePath);
    if (kind === "interrupt") return running;
    if (kind === "stop") return running || this.getMessages(filePath).length > 0;
    return kind !== "compile" || Boolean(this.build && !running);
  },

  // ============================================
  // TYPST PATH RESOLUTION
  // ============================================

  /**
   * Resolve the typst executable path.
   * Priority: custom config > bundled binary > system PATH
   * @returns {Promise<{exePath: string|null, extraArgs: string[]}>}
   */
  async resolveTypstPath(signal) {
    signal?.throwIfAborted();
    const command = lumine.config.get(`${PACKAGE_NAME}.typstPath`) || "typst";
    let exe = "typst";
    let extraArgs = [];

    if (command !== "typst") {
      const configuredPath = command.trim();
      if (path.isAbsolute(configuredPath) && (await pathExists(configuredPath, signal))) {
        return { exePath: configuredPath, extraArgs };
      }
      [exe, ...extraArgs] = configuredPath.split(/\s+/);
      if (exe !== configuredPath && path.isAbsolute(exe) && (await pathExists(exe, signal))) {
        log("Using custom path:", exe);
        return { exePath: exe, extraArgs };
      }
    } else {
      const binPath = require("./typst-installer").getBinPath();
      if (await pathExists(binPath, signal)) {
        log("Using bundled binary:", binPath);
        return { exePath: binPath, extraArgs };
      }
    }

    let found;
    if (process.platform === "win32") {
      found = await findWindowsExecutable(exe, signal);
    } else {
      try {
        const { stdout } = await runExecutable("which", [exe], {
          signal,
          timeout: PATH_LOOKUP_TIMEOUT_MS,
        });
        signal?.throwIfAborted();
        found = stdout.trim().split(/\r?\n/)[0];
      } catch (error) {
        signal?.throwIfAborted();
        if (error.killed) throw new Error("Timed out while locating Typst.", { cause: error });
      }
    }
    if (found) {
      log("Using PATH command:", found);
      return { exePath: found, extraArgs };
    }

    return { exePath: null, extraArgs: [] };
  },

  // ============================================
  // COMPILE COMMAND
  // ============================================

  async compile(event) {
    const owner = this.owner;
    if (!owns(this, owner)) return;
    const { context, editor: documentEditor, filePath } = this.documentContext(event);
    if (!isTypstPath(filePath)) return;
    const editor = documentEditor ?? this.editorForPath(filePath, context);
    clearPendingPreview(editor);
    const item = context?.documentItem;
    const itemPath = item?.getPath?.() ?? item?.filePath;
    const editorPath = editor?.getPath();
    const buffer = editor?.getBuffer?.();
    if (this.isBuilding(filePath)) return;
    const service = this.build;
    const key = normalizePathForTypst(path.resolve(filePath));
    const request = {};
    owner.compileRequests.set(key, request);
    try {
      if (editor && editor.getFileState() !== "unmodified") await editor.save();
      if (
        !owns(this, owner) ||
        this.build !== service ||
        owner.compileRequests.get(key) !== request ||
        editor?.isDestroyed() ||
        item?.isDestroyed?.() ||
        (item?.getPath?.() ?? item?.filePath) !== itemPath ||
        (editor && (editor.getBuffer?.() !== buffer || editor.getPath() !== editorPath))
      )
        return;
      if (!editor && !fs.existsSync(filePath)) return;
      return this.runCompilation(filePath);
    } finally {
      if (owner.compileRequests.get(key) === request) owner.compileRequests.delete(key);
    }
  },

  runCompilation(filePath) {
    if (!this.active || !this.build || !isTypstPath(filePath)) return false;
    return this.build.run({ providerId: PACKAGE_NAME, filePath, reason: "manual" });
  },

  async prepareBuild(filePath, signal, { dependencyReport = true } = {}) {
    const executable = await this.resolveTypstPath(signal);
    signal?.throwIfAborted();
    const { exePath } = executable;
    if (!exePath) {
      lumine.notifications.addError("typst not found", {
        persistent: true,
        description: "Install Typst from the command palette or configure its executable path.",
        buttons: [{ text: "Install Typst", onDidClick: () => this.installTypst() }],
      });
      throw new Error("typst not found");
    }
    const config = {
      ...executable,
      format: lumine.config.get(`${PACKAGE_NAME}.outputFormat`) || "pdf",
      fontPaths: [...(lumine.config.get(`${PACKAGE_NAME}.fontPaths`) || [])],
      additionalArgs: [...(lumine.config.get(`${PACKAGE_NAME}.additionalArgs`) || [])],
      debug: lumine.config.get(`${PACKAGE_NAME}.debug`) === true,
    };
    if (dependencyReport)
      config.dependencyReport = await this.supportsDependencyReport(executable, signal);
    signal?.throwIfAborted();
    return require("./typst-target").describeTarget(filePath, config);
  },

  async supportsDependencyReport(executable, signal) {
    const { isNativeTypst } = require("./typst-target");
    if (!isNativeTypst(executable)) return false;
    const owner = this.owner;
    const { exePath } = executable;
    const stat = await fs.promises.stat(exePath).catch(() => null);
    signal?.throwIfAborted();
    if (!stat?.isFile()) return false;
    const revision = `${stat.mtimeMs}:${stat.size}`;
    const cached = owner.compilerVersions.get(exePath);
    if (cached?.revision === revision) return cached.supported;
    let supported = false;
    try {
      const { stdout } = await exec(exePath, ["--version"], {
        timeout: 3000,
        windowsHide: true,
        signal,
      });
      const version = /^typst (\d+)\.(\d+)\./m.exec(stdout);
      supported = Boolean(version && (Number(version[1]) > 0 || Number(version[2]) >= 15));
    } catch (error) {
      signal?.throwIfAborted();
      log("Unable to detect Typst version", error.message);
    }
    if (owns(this, owner)) owner.compilerVersions.set(exePath, { revision, supported });
    return supported;
  },

  // ============================================
  // COMPILE ON SAVE
  // ============================================

  toggleCompileOnSave(event) {
    const { editor, filePath } = this.documentContext(event);
    if (!editor && !filePath) return;
    clearPendingPreview(editor);
    if (!filePath) {
      lumine.notifications.addWarning("File not saved");
      return;
    }
    if (!isTypstPath(filePath)) {
      lumine.notifications.addWarning("Not a Typst file");
      return;
    }

    const enabled = this.isCompileOnSaveEnabledForFile(filePath);

    if (this.setCompileOnSaveForFile(filePath, !enabled))
      log(`Compile on save ${enabled ? "disabled" : "enabled"} for ${path.basename(filePath)}`);
  },

  isCompileOnSaveEnabledForFile(filePath) {
    const key = filePath && normalizePathForTypst(path.resolve(filePath));
    return Boolean(
      key &&
      this.getCompileOnSaveFiles().some(
        (file) => normalizePathForTypst(path.resolve(file)) === key,
      ),
    );
  },

  setCompileOnSaveForFile(filePath, enabled) {
    if (!isTypstPath(filePath) || !this.build) return false;
    return this.build.setObserved({ providerId: PACKAGE_NAME, filePath }, enabled);
  },

  getCompileOnSaveFiles() {
    return (
      this.build?.getObserved({ providerId: PACKAGE_NAME }).map((entry) => entry.filePath) ?? []
    );
  },

  showObservedFiles() {
    return this.ensureObservedFilesList().show();
  },

  clearCompileOnSaveFiles() {
    this.build?.clearObserved({ providerId: PACKAGE_NAME });
    this.observedFilesList?.update();
  },

  getJobs(activeOnly = false) {
    return this.build?.getJobs({ providerId: PACKAGE_NAME, activeOnly }) ?? [];
  },

  getJob(filePath) {
    return this.build?.getJob({ providerId: PACKAGE_NAME, filePath }) ?? null;
  },

  isBuilding(filePath) {
    return ["preparing", "running", "collecting"].includes(this.getJob(filePath)?.state);
  },

  interrupt(event) {
    const { filePath } = this.documentContext(event);
    if (filePath) return this.interruptFile(filePath);
  },

  interruptAll() {
    return this.build?.stopAll({ providerId: PACKAGE_NAME }) ?? 0;
  },

  interruptFile(filePath) {
    if (!isTypstPath(filePath)) return false;
    return this.build?.stop({ providerId: PACKAGE_NAME, filePath }) ?? false;
  },

  // ============================================
  // PDF OPENING
  // ============================================

  openPdf(event) {
    const { filePath, pdfPath } = this.documentContext(event);
    if (!isTypstPath(filePath)) return;

    if (this.isBuilding(filePath)) return this.waitForBuildAndOpen(filePath);

    const outputPath = pdfPath || this.getCompletedOutputPath(filePath);
    if (!outputPath || !fs.existsSync(outputPath)) {
      lumine.notifications.addWarning("Output file not found", {
        detail: outputPath
          ? `Expected file: ${outputPath}\n\nPlease compile the Typst file first.`
          : "Please compile the Typst file first.",
        persistent: true,
      });
      return;
    }

    return this._openPdfDirect(outputPath, filePath);
  },

  getCompletedOutputPath(filePath) {
    const latestJob = this.getJob(filePath);
    const completed =
      latestJob?.state === "passed"
        ? latestJob
        : this.build
            ?.getJobs({ providerId: PACKAGE_NAME, filePath })
            .findLast((job) => job.state === "passed");
    if (completed) return completed.artifacts?.[0]?.path;
    return getOutputPath(filePath, lumine.config.get(`${PACKAGE_NAME}.outputFormat`) || "pdf");
  },

  _openPdfDirect(outputPath, filePath, options) {
    return this.openPdfOutput(outputPath, filePath, this.build, undefined, options).catch(
      (error) => {
        lumine.notifications.addError("Failed to open output file", {
          detail: error.message,
          persistent: true,
        });
      },
    );
  },

  openPdfOutput(outputPath, filePath, service, signal, options) {
    signal?.throwIfAborted();
    if (filePath) service?.associateArtifact({ providerId: PACKAGE_NAME, filePath }, outputPath);
    signal?.throwIfAborted();
    return lumine.workspace.open(outputPath, {
      searchAllPanes: true,
      ...options,
      ...(signal ? { signal } : {}),
    });
  },

  waitForBuildAndOpen(filePath, open = (output, source) => this._openPdfDirect(output, source)) {
    const service = this.build;
    const owner = this.owner;
    if (!service || !owns(this, owner)) return;
    const pendingOpens = this.pendingPdfOpens;
    const key = normalizePathForTypst(path.resolve(filePath));
    const existing = pendingOpens.get(key);
    if (existing?.service === service) {
      existing.open = open;
      return;
    }
    existing?.dispose();

    const notification = lumine.notifications.addInfo("Waiting for compilation to finish...", {
      description: "The output will open automatically when the build completes.",
      persistent: true,
    });
    const target = { providerId: PACKAGE_NAME, filePath };
    const current = () => owns(this, owner) && this.build === service;
    const pending = {
      service,
      open,
      timeout: null,
      dispose: () => {
        if (pendingOpens.get(key) !== pending) return;
        pendingOpens.delete(key);
        subscription.dispose();
        notification.dismiss();
        clearTimeout(pending.timeout);
      },
    };
    const subscription = service.onDidFinishJob((job) => {
      if (
        job.providerId !== PACKAGE_NAME ||
        normalizePathForTypst(path.resolve(job.filePath)) !== key
      )
        return;
      if (!current()) return pending.dispose();
      if (service.getJob(target) !== job) return;
      if (job.state !== "passed") return pending.dispose();
      clearTimeout(pending.timeout);
      pending.timeout = setTimeout(() => {
        pending.timeout = null;
        if (!current()) return pending.dispose();
        if (service.getJob(target) !== job) return;
        pending.dispose();
        const outputPath = job.artifacts?.[0]?.path;
        if (outputPath && current()) pending.open(outputPath, job.filePath);
      }, 100);
    });
    pendingOpens.set(key, pending);
  },

  clearPendingPdfOpens() {
    for (const pending of this.pendingPdfOpens?.values() || []) {
      pending.dispose();
    }
  },

  splitPdfSource(event) {
    const { context, filePath, pdf } = this.documentContext(event);
    if (!isTypstPath(filePath)) return;
    const options = { split: pdf ? "left" : "right", searchAllPanes: true };
    if (context?.documentPane) {
      options.pane = context.documentPane;
      options.searchAllPanes = "window";
    }
    if (!pdf && this.isBuilding(filePath)) {
      return this.waitForBuildAndOpen(filePath, (output, source) =>
        this._openPdfDirect(output, source, options),
      );
    }
    const target = pdf ? filePath : this.getCompletedOutputPath(filePath);
    if (!target || !fs.existsSync(target)) {
      lumine.notifications.addWarning(
        pdf ? "Typst file not found." : "Output file not found. Compile first.",
      );
      return;
    }
    return pdf
      ? lumine.workspace.open(target, options)
      : this._openPdfDirect(target, filePath, options);
  },

  stopAndClearDiagnostics(event) {
    const { filePath } = this.documentContext(event);
    if (!isTypstPath(filePath)) return;
    this.interruptFile(filePath);
    this.build?.clearMessages({ providerId: PACKAGE_NAME, filePath });
  },

  cleanLinter() {
    this.build?.clearMessages({ providerId: PACKAGE_NAME });
    lumine.commands.invalidateAvailability();
  },

  getMessages(filePath = null) {
    return (
      this.build?.getMessages({ providerId: PACKAGE_NAME, ...(filePath ? { filePath } : {}) }) ?? []
    );
  },

  // ============================================
  // ADDITIONAL COMMANDS
  // ============================================

  async listFonts() {
    const owner = this.owner;
    if (!owns(this, owner)) return;
    const request = new AbortController();
    owner.fontListRequest?.abort();
    owner.fontListRequest = request;
    const current = () => owns(this, owner) && owner.fontListRequest === request;
    try {
      const { exePath, extraArgs } = await this.resolveTypstPath(request.signal);
      if (!current()) return;
      if (!exePath) {
        lumine.notifications.addError("typst not found", {
          persistent: true,
          buttons: [
            {
              text: "Install Typst",
              onDidClick: () => {
                if (owns(this, owner)) return this.installTypst();
              },
            },
          ],
        });
        return;
      }

      const { stdout } = await runExecutable(exePath, [...extraArgs, "fonts"], {
        signal: request.signal,
        timeout: FONT_LIST_TIMEOUT_MS,
      });
      if (current()) {
        lumine.notifications.addInfo("Available Fonts", { detail: stdout, persistent: true });
      }
    } catch (error) {
      if (current()) {
        lumine.notifications.addError("Failed to list fonts", {
          detail: error.killed ? "Typst timed out while listing fonts." : error.message,
          persistent: true,
        });
      }
    } finally {
      if (owner.fontListRequest === request) owner.fontListRequest = null;
    }
  },

  async installTypst() {
    const owner = this.owner;
    if (!owns(this, owner)) return;
    for (const previous of owner.installations.keys()) previous.abort();
    const request = new AbortController();
    const { signal } = request;
    const sequence = Symbol("install Typst");
    const notification = lumine.notifications.addInfo("Installing Typst...", {
      sequence,
      persistent: true,
      description: `Platform: ${process.platform}-${process.arch}`,
      buttons: [{ text: "Cancel", onDidClick: () => request.abort() }],
    });
    const dismiss = () => notification.dismiss();
    signal.addEventListener("abort", dismiss, { once: true });

    try {
      if (!owns(this, owner)) return;
      const install = require("./typst-installer").install("latest", { signal });
      owner.installations.set(request, install);
      const result = await install;
      if (signal.aborted) return;
      owner.compilerVersions.delete(result.path);
      lumine.notifications.addSuccess(`Typst ${result.version} installed.`, {
        sequence,
        detail: `Binary: ${result.path}`,
        persistent: true,
      });
      log(`Installed typst ${result.version} to ${result.path}`);
    } catch (err) {
      if (signal.aborted) return;
      lumine.notifications.addError("Failed to install typst.", {
        sequence,
        persistent: true,
        detail: err.message,
      });
      log("Install error:", err.message);
    } finally {
      owner.installations.delete(request);
      signal.removeEventListener("abort", dismiss);
      dismiss();
    }
  },
};
