const childProcess = require("node:child_process");
const { createHash } = require("node:crypto");
const { createWriteStream, promises: fs } = require("node:fs");
const https = require("node:https");
const path = require("node:path");
const { json } = require("node:stream/consumers");
const { pipeline } = require("node:stream/promises");
const { terminateOwnedProcess } = require("lumine");

const BIN_DIR = path.join(__dirname, "..", "bin");
const WINDOWS = process.platform === "win32";
const BINARY = WINDOWS ? "typst.exe" : "typst";
const TAR = WINDOWS ? path.join(process.env.SystemRoot, "System32", "tar.exe") : "tar";

function getAssetName() {
  const arch = { x64: "x86_64", arm64: "aarch64" }[process.arch];
  const platform = {
    win32: "pc-windows-msvc.zip",
    linux: "unknown-linux-musl.tar.xz",
    darwin: "apple-darwin.tar.xz",
  }[process.platform];
  if (!arch || !platform)
    throw new Error(`Unsupported platform: ${process.platform}-${process.arch}`);
  return `typst-${arch}-${platform}`;
}

function getBinPath(directory = BIN_DIR) {
  return path.join(directory, BINARY);
}

async function request(url, signal) {
  const headers = { "User-Agent": "typst-tools" };
  for (let redirects = 0; redirects <= 5; redirects++) {
    signal.throwIfAborted();
    const response = await new Promise((resolve, reject) => {
      https.get(url, { headers, signal }, resolve).once("error", reject);
    });
    const {
      statusCode,
      headers: { location },
    } = response;
    if (statusCode === 200) return response;
    response.destroy();
    if (statusCode < 300 || statusCode >= 400 || !location) throw new Error(`HTTP ${statusCode}`);
    url = new URL(location, url).href;
  }
  throw new Error("Too many redirects while downloading Typst.");
}

async function fetchRelease(tag, signal) {
  const ref = tag === "latest" ? tag : `tags/${encodeURIComponent(tag)}`;
  const response = await request(
    `https://api.github.com/repos/typst/typst/releases/${ref}`,
    signal,
  );
  const { tag_name: version, assets } = await json(response);
  const name = getAssetName();
  const asset = assets.find((candidate) => candidate.name === name);
  if (!asset) throw new Error(`No Typst binary found for ${name} in ${version}.`);
  const url = `https://github.com/typst/typst/releases/download/${encodeURIComponent(version)}/${name}`;
  if (
    !/^v\d+\.\d+\.\d+[\w.-]*$/.test(version) ||
    (tag !== "latest" && version !== tag) ||
    asset.browser_download_url !== url ||
    !Number.isSafeInteger(asset.size) ||
    asset.size <= 0 ||
    !/^sha256:[0-9a-f]{64}$/.test(asset.digest)
  ) {
    throw new Error(`Invalid release metadata for ${name}.`);
  }
  return { version, name, url, size: asset.size, digest: asset.digest };
}

async function download(release, archive, signal) {
  const response = await request(release.url, signal);
  const hash = createHash("sha256");
  let size = 0;
  async function* verify(chunks) {
    for await (const chunk of chunks) {
      size += chunk.length;
      if (size > release.size) throw new Error("Typst download exceeds the expected size.");
      hash.update(chunk);
      yield chunk;
    }
  }
  await pipeline(response, verify, createWriteStream(archive, { flags: "wx" }), { signal });
  if (size !== release.size || `sha256:${hash.digest("hex")}` !== release.digest)
    throw new Error("Typst download failed its integrity check.");
}

// tar may start a decompressor. Own its process group so cancellation cannot
// leave an extractor writing into a directory that is being removed.
async function runTool(executable, args, cwd, signal, output = "pipe") {
  signal.throwIfAborted();
  const child = childProcess.spawn(executable, args, {
    cwd,
    detached: !WINDOWS,
    windowsHide: true,
    stdio: ["ignore", output, "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk) => {
    if (stdout.length <= 65536) stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr = (stderr + chunk).slice(0, 4096);
  });
  const { promise, resolve, reject } = Promise.withResolvers();
  const abort = async () => {
    const result = await terminateOwnedProcess(child, { scope: WINDOWS ? "tree" : "group" });
    child.stdout?.destroy();
    child.stderr.destroy();
    reject(result.error ?? signal.reason);
  };
  child.once("error", (error) => {
    if (!signal.aborted) reject(error);
  });
  child.once("close", (code) => {
    if (!signal.aborted) resolve(code);
  });
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  try {
    const code = await promise;
    signal.throwIfAborted();
    if (code !== 0)
      throw new Error(stderr.trim() || `${path.basename(executable)} exited with ${code}.`);
    if (stdout.length > 65536)
      throw new Error(`Excessive output from ${path.basename(executable)}.`);
    return stdout;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function extractBinary(stage, release, signal) {
  // Stream only the chosen member to an owned file. No archive path or link
  // is ever used to create a filesystem entry.
  const entries = await runTool(TAR, ["-tf", release.name], stage, signal);
  const candidates = entries
    .split(/\r?\n/)
    .filter(
      (entry) =>
        entry === BINARY || (/^\w[\w.-]*\/[^/]+$/.test(entry) && entry.endsWith(`/${BINARY}`)),
    );
  if (candidates.length !== 1)
    throw new Error(`Expected exactly one ${BINARY} in the Typst archive.`);
  const candidate = getBinPath(stage);
  const file = await fs.open(candidate, "wx", 0o755);
  try {
    await runTool(TAR, ["-xOf", release.name, "--", candidates[0]], stage, signal, file.fd);
    if (!(await file.stat()).size) throw new Error("Empty Typst binary.");
  } finally {
    await file.close();
  }
  const probe = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
  const version = await runTool(candidate, ["--version"], stage, probe);
  const [name, number] = version.trim().split(/\s+/);
  if (name !== "typst" || `v${number}` !== release.version)
    throw new Error(`The extracted compiler does not match Typst ${release.version}.`);
}

// An antivirus lock on a temporary file must not turn a successful install
// into an apparent failure or hide a more useful download or extraction error.
async function cleanup(file, recursive = false) {
  try {
    await fs.rm(file, { recursive, force: true, maxRetries: 3 });
  } catch (error) {
    console.warn(`[typst-tools] Could not remove ${file}`, error);
  }
}

async function install(tag = "latest", { signal, directory = BIN_DIR } = {}) {
  const deadline = AbortSignal.timeout(5 * 60 * 1000);
  signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const release = await fetchRelease(tag, signal);
  signal.throwIfAborted();
  await fs.mkdir(directory, { recursive: true });
  const stage = await fs.mkdtemp(path.join(directory, ".install-"));
  const binary = getBinPath(directory);
  try {
    await download(release, path.join(stage, release.name), signal);
    await extractBinary(stage, release, signal);
    // A single same-volume rename is the entire commit. A retry in another
    // window waits out any earlier rename that has already reached the OS.
    const locks = document.defaultView.navigator.locks;
    await locks.request(`typst-tools:install:${directory}`, { signal }, () => {
      signal.throwIfAborted();
      return fs.rename(getBinPath(stage), binary);
    });
    // The executable itself now supplies its version through --version.
    await cleanup(path.join(directory, ".version"));
    return { version: release.version, path: binary };
  } finally {
    await cleanup(stage, true);
  }
}

module.exports = { getAssetName, getBinPath, install };
