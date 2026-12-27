import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { SessionStore } from "../src/store.js";

describe("SessionStore", () => {
  test("falls back cleanly when preferred dataDir is not writable", () => {
    // Passing a file path as a parent directory triggers mkdirSync failure reliably across OSes
    const tmpFile = path.join(os.tmpdir(), `agentshunt-block-${Date.now()}.tmp`);
    fs.writeFileSync(tmpFile, "blocker", "utf8");
    try {
      const store = new SessionStore({
        dataDir: path.join(tmpFile, "nested"),
        persist: true,
        initialLabel: "Fallback Check"
      });
      expect(store.getActiveSession().label).toBe("Fallback Check");
    } finally {
      fs.rmSync(tmpFile, { force: true });
    }
  });
});
