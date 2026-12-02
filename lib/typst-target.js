const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { getOutputPath } = require("./utils");

const FORMATS = new Set(["pdf", "png", "svg"]);
const VALUE_OPTIONS = new Set([
  "--root",
  "--input",
  "--font-path",
  "--package-path",
  "--package-cache-path",
  "--creation-timestamp",
  "--pages",
  "--pdf-standard",
  "--pdf-tagged",
  "--ppi",
  "--jobs",
  "-j",
  "--features",
  "--diagnostic-format",
]);
const FLAG_OPTIONS = new Set([
  "--ignore-system-fonts",
  "--ignore-embedded-fonts",
  "--pretty",
  "--no-pdf-tags",
]);

const pathKey = (filePath) => {
  const absolute = path.resolve(filePath);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
};

function parseOptions(additionalArgs, configuredFormat) {
  const args = [];
  let format = configuredFormat;
  let root;
  let openViewer = false;
  for (let index = 0; index < additionalArgs.length; index++) {
    if (typeof additionalArgs[index] !== "string")
      throw new TypeError("Typst additional arguments must be strings.");
    const option = additionalArgs[index];
    const equals = option.indexOf("=");
    let name = equals < 0 ? option : option.slice(0, equals);
    let value = equals < 0 ? undefined : option.slice(equals + 1);
    if (/^-[fj][^-=]/.test(name)) {
      value = option.slice(2);
      name = option.slice(0, 2);
    }
    if (name === "-f" || name === "--format" || VALUE_OPTIONS.has(name)) {
      value ??= additionalArgs[++index];
      if (typeof value !== "string" || !value || value.startsWith("--"))
        throw new Error(`Typst option ${name} requires a value.`);
      if (name === "-f" || name === "--format") format = value.toLowerCase();
      else {
        args.push(`${name}=${value}`);
        if (name === "--root") root = value;
      }
    } else if (FLAG_OPTIONS.has(name) && value === undefined) {
      args.push(name);
    } else if (name === "--open") {
      // The optional viewer value must not consume the input positional.
      if (
        value === undefined &&
        typeof additionalArgs[index + 1] === "string" &&
        !additionalArgs[index + 1].startsWith("-")
      )
        value = additionalArgs[++index];
      args.push(value === undefined ? name : `${name}=${value}`);
      openViewer = true;
    } else {
      throw new Error(`Unsupported Typst additional argument: ${option}`);
    }
  }
  if (!FORMATS.has(format)) throw new Error(`Unsupported Typst output format: ${format}`);
  return { args, format, root, openViewer };
}

function isNativeTypst({ exePath, extraArgs = [] }) {
  return !extraArgs.length && /^typst(?:\.exe)?$/i.test(path.basename(exePath));
}

function profileGuard() {
  return path.join(lumine.getConfigDirPath(), "storage", "typst-output-guard");
}

function describeTarget(filePath, config) {
  const {
    exePath,
    extraArgs,
    fontPaths,
    additionalArgs,
    format: configuredFormat,
    dependencyReport,
  } = config;
  const { args, format, root, openViewer } = parseOptions(additionalArgs, configuredFormat);
  const cwd = path.dirname(filePath);
  const outputPath = getOutputPath(filePath, format);
  const pages = format !== "pdf";
  const outputTemplate = pages
    ? outputPath.slice(0, -(format.length + 1)) + `-{0p}.${format}`
    : outputPath;
  const scope = isNativeTypst(config) ? "shared" : "exclusive";
  const dependencyPath = dependencyReport
    ? path.join(lumine.getConfigDirPath(), "storage", "typst-dependencies", `${randomUUID()}.json`)
    : null;
  const commandArgs = [...extraArgs, "compile"];
  for (const fontPath of fontPaths) if (fontPath) commandArgs.push(`--font-path=${fontPath}`);
  commandArgs.push("--format", format, ...args);
  if (dependencyPath) commandArgs.push("--deps", dependencyPath, "--deps-format", "json");
  commandArgs.push("--", path.basename(filePath), path.basename(outputTemplate));
  return {
    cmd: exePath,
    args: commandArgs,
    cwd,
    shell: false,
    traceProcess: config.debug,
    format,
    outputPath,
    outputTemplate,
    openViewer,
    dependencyPath,
    typstRoot: path.resolve(cwd, root ?? process.env.TYPST_ROOT ?? "."),
    exclusiveOutput: outputPath,
    outputLocks: [
      { scope: "profile", path: profileGuard(), mode: scope },
      { path: cwd, mode: pages ? "exclusive" : "shared" },
    ],
    ...(scope === "exclusive" && { artifactScope: "profile" }),
    artifacts: pages ? [] : [{ path: outputPath, kind: format, sourcePath: filePath }],
  };
}

function commandOutputLocks(plan) {
  if (!isNativeTypst({ exePath: plan.cmd }) || plan.args?.[0] !== "compile") return [];
  // A project target controls its own output positional and side-output paths.
  return [{ scope: "profile", path: profileGuard(), mode: "exclusive" }];
}

function reportPath(cwd, filePath) {
  return path.resolve(
    cwd,
    process.platform === "win32"
      ? filePath.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "")
      : filePath,
  );
}

async function readDependencyReport(plan) {
  if (!plan?.dependencyPath) return null;
  let report;
  try {
    report = JSON.parse(await fs.readFile(plan.dependencyPath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const normalize = (entries) =>
    entries
      .filter((entry) => typeof entry === "string" && entry && !entry.includes("\0"))
      .map((entry) => reportPath(plan.cwd, entry));
  if (!Array.isArray(report.inputs) || !Array.isArray(report.outputs)) return null;
  return { inputs: normalize(report.inputs), outputs: normalize(report.outputs) };
}

function pagePattern(plan) {
  const template = path.basename(plan.outputTemplate);
  const suffix = `-{0p}.${plan.format}`;
  const prefix = template.slice(0, -suffix.length).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${prefix}-[0-9]+\\.${plan.format}$`, process.platform === "win32" ? "i" : "");
}

async function outputCandidates(plan) {
  if (plan.format === "pdf") return [plan.outputPath];
  const pattern = pagePattern(plan);
  return (await fs.readdir(plan.cwd))
    .filter((name) => pattern.test(name))
    .sort()
    .map((name) => path.join(plan.cwd, name));
}

async function fingerprint(filePath) {
  try {
    const stat = await fs.stat(filePath, { bigint: true });
    return stat.isFile() && stat.size > 0n
      ? [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":")
      : null;
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return null;
    throw error;
  }
}

async function prepareOutputs(plan) {
  if (plan.dependencyPath) await fs.mkdir(path.dirname(plan.dependencyPath), { recursive: true });
  const before = new Map();
  for (const filePath of await outputCandidates(plan))
    before.set(pathKey(filePath), await fingerprint(filePath));
  return before;
}

async function actualOutputs(plan, sourcePath, report, signal) {
  const pattern = plan.format === "pdf" ? null : pagePattern(plan);
  const candidates = report?.outputs ?? (await outputCandidates(plan));
  const paths = new Map();
  for (const filePath of candidates) {
    signal.throwIfAborted();
    const key = pathKey(filePath);
    if (
      pattern
        ? pathKey(path.dirname(filePath)) !== pathKey(plan.cwd) ||
          !pattern.test(path.basename(filePath))
        : key !== pathKey(plan.outputPath)
    )
      continue;
    const version = await fingerprint(filePath);
    if (version && (report || version !== plan.outputBefore?.get(key))) paths.set(key, filePath);
  }
  signal.throwIfAborted();
  let files = [...paths.values()];
  if (pattern && files.length === 1 && !plan.openViewer) {
    await fs.rename(files[0], plan.outputPath);
    files = [plan.outputPath];
  }
  return files.map((filePath) => ({ path: filePath, kind: plan.format, sourcePath }));
}

module.exports = {
  actualOutputs,
  commandOutputLocks,
  describeTarget,
  isNativeTypst,
  parseOptions,
  prepareOutputs,
  readDependencyReport,
};
