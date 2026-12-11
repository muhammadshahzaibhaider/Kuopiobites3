import assert from "node:assert/strict";
import { test } from "node:test";
import { nextPreorderSundays, validatePreorder } from "../src/lib/v3.ts";
import { createRequire } from "node:module";

// Backend-only CI installs dependencies in backend/. Also exercise the deployed
// frontend implementation when its dependencies have been installed.
const frontendRequire = createRequire(new URL("../../frontend/package.json", import.meta.url));
let frontendInstalled = true;
try {
  frontendRequire.resolve("clsx");
} catch (error) {
  if (error.code !== "MODULE_NOT_FOUND") throw error;
  frontendInstalled = false;
}
const implementations = {
  backend: { nextPreorderSundays, validatePreorder },
  frontend: frontendInstalled ? await import("../../frontend/src/lib/v3.ts") : null,
};

const settings = {
  preorder: { enabled: true, cutoffDay: 6, cutoffTime: "18:00", slots: ["12:00"] },
  blockedSlots: [],
};

for (const [label, instant, firstSunday, followingSunday] of [
  ["Friday", "2026-12-11T12:00Z", "2026-12-13", "2026-12-20"],
  ["Saturday before cutoff", "2026-12-12T15:59:59Z", "2026-12-13", "2026-12-20"],
  ["Saturday at cutoff", "2026-12-12T16:00Z", "2026-12-20", "2026-12-27"],
  ["Saturday after cutoff", "2026-12-12T16:00:01Z", "2026-12-20", "2026-12-27"],
  ["Sunday", "2026-12-13T10:00Z", "2026-12-20", "2026-12-27"],
  ["spring clock change, late Friday", "2026-03-27T21:45Z", "2026-03-29", "2026-04-05"],
  ["spring clock change, Sunday", "2026-03-28T22:15Z", "2026-04-05", "2026-04-12"],
  ["autumn clock change, early Friday", "2026-10-22T21:15Z", "2026-10-25", "2026-11-01"],
  ["autumn clock change, Sunday", "2026-10-24T21:15Z", "2026-11-01", "2026-11-08"],
]) {
  for (const [app, impl] of Object.entries(implementations)) {
    test(app + ": " + label, { skip: impl ? false : "frontend dependencies not installed" }, t => {
      t.mock.timers.enable({ apis: ["Date"], now: Date.parse(instant) });
      assert.deepEqual(impl.nextPreorderSundays(settings), [firstSunday, followingSunday]);
      const slot = { date: firstSunday, time: "12:00" };
      assert.equal(impl.validatePreorder(settings, [{ preorder: true }], slot), null);
      if (firstSunday === "2026-12-20") {
        assert.equal(impl.validatePreorder(settings, [{ preorder: true }], { ...slot, date: "2026-12-13" }), "pre.errCutoff");
      }
      assert.equal(impl.validatePreorder(settings, [{ preorder: false }]), null);
    });
  }
}
