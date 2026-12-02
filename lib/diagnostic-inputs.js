const fs = require("node:fs");
const path = require("node:path");

const FILE_READERS = new Set([
  "read",
  "image",
  "bibliography",
  "csv",
  "json",
  "yaml",
  "xml",
  "cbor",
]);

function* tokens(text) {
  const pattern = /\/\*|\/\/[^\r\n]*|"(?:\\.|[^"\\\r\n])*"|[A-Za-z][\w-]*|[^\s]/g;
  for (let match; (match = pattern.exec(text));) {
    const token = match[0];
    if (token.startsWith("//")) continue;
    if (token === "/*") {
      const comment = /\/\*|\*\//g;
      comment.lastIndex = pattern.lastIndex;
      let depth = 1;
      while (depth && (match = comment.exec(text))) depth += match[0] === "/*" ? 1 : -1;
      if (depth) return;
      pattern.lastIndex = comment.lastIndex;
      continue;
    }
    yield token;
  }
}

function localReferences(text) {
  const paths = [];
  let previous, beforePrevious;
  for (const token of tokens(text)) {
    if (
      token.startsWith('"') &&
      token.endsWith('"') &&
      (previous === "import" ||
        previous === "include" ||
        (previous === "(" && FILE_READERS.has(beforePrevious)))
    ) {
      const file = token.slice(1, -1).replace(/\\(["\\])/g, "$1");
      if (file && !file.startsWith("@")) paths.push(file);
    }
    beforePrevious = previous;
    previous = token;
  }
  return paths;
}

function within(root, filePath) {
  const relative = path.relative(root, filePath);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function physicalPath(filePath) {
  try {
    return fs.realpathSync.native(filePath);
  } catch {
    return null;
  }
}

function collectInputs(filePath, root, previousInputs = []) {
  const inputPaths = new Set(previousInputs);
  inputPaths.add(filePath);
  const pending = [filePath];
  const visited = new Set();
  const physicalRoot = physicalPath(root) ?? root;
  while (pending.length) {
    const input = pending.pop();
    const physical = physicalPath(input);
    if (
      !physical ||
      visited.has(physical) ||
      (input !== filePath && !within(physicalRoot, physical))
    )
      continue;
    visited.add(physical);
    let text;
    try {
      text = fs.readFileSync(input, "utf8");
    } catch {
      continue;
    }
    for (const reference of localReferences(text)) {
      const candidate = reference.startsWith("/")
        ? path.resolve(root, `.${reference}`)
        : path.resolve(path.dirname(input), reference);
      if (!within(root, candidate)) continue;
      const actual = physicalPath(candidate);
      if (actual && !within(physicalRoot, actual)) continue;
      inputPaths.add(candidate);
      if (/\.typ$/i.test(candidate)) pending.push(candidate);
    }
  }
  return [...inputPaths];
}

module.exports = collectInputs;
