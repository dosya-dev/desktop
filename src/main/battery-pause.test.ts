import { test } from "node:test";
import assert from "node:assert/strict";
import { batteryPause } from "./battery-pause.ts";

function setUp(state: { on: boolean; globalPaused?: boolean }) {
  const calls: string[] = [];
  const s = { globalPaused: false, unreadable: false, ...state };
  const apply = batteryPause(() => ({
    getConfig: async () => { if (s.unreadable) throw new Error("no answer in time"); return { pauseOnBattery: s.on }; },
    getStatus: () => ({ globalPaused: s.globalPaused }),
    pauseAllTransient: async () => { calls.push("pause"); },
    resumeAllTransient: async () => { calls.push("resume"); },
  }));
  return { apply, calls, s };
}

test("unplugging pauses and plugging in resumes, as long as the setting is on", async () => {
  const { apply, calls } = setUp({ on: true });
  await apply(true);
  await apply(false);
  await apply(false);
  assert.deepEqual(calls, ["pause", "resume"]);
});

test("switching the setting on while on battery pauses, switching it off resumes", async () => {
  const { apply, calls, s } = setUp({ on: false });
  await apply(true);
  assert.deepEqual(calls, []);
  s.on = true;
  await apply(true);
  s.on = false;
  await apply(true);
  await apply(false);
  assert.deepEqual(calls, ["pause", "resume"]);
});

test("a pause the person chose is not touched", async () => {
  const { apply, calls, s } = setUp({ on: true, globalPaused: true });
  await apply(true);
  s.on = false;
  await apply(true);
  await apply(false);
  assert.deepEqual(calls, []);
});

test("nothing happens without an engine or a readable setting", async () => {
  await batteryPause(() => null)(true);
  const { apply, calls, s } = setUp({ on: true });
  s.unreadable = true;
  await apply(true);
  assert.deepEqual(calls, []);
});
