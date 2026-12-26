const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const manifest = require("../../package.json");

describe("typst-tools bootstrap", () => {
  it("uses passive service exchange and JavaScript registration", () => {
    for (const descriptor of Object.values(manifest.providedServices || {})) {
      assert.equal(descriptor.activation, undefined);
    }
  });
});
