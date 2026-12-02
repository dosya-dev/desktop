/**
 * Live resource monitor: samples the whole app's memory, the machine's
 * available memory, the power source and (macOS) the thermal state, turns
 * that into a ResourceBudget (resource-budget.ts), and hands every change to
 * the sync engine and to every window.
 *
 * Cost is the point, so it stays cheap: one getAppMetrics() call per sample,
 * every 30 s while a window is visible or sync is moving data, and no timer
 * at all otherwise (nobody would act on the answer). Showing a window, sync
 * starting, an engine fork, a thermal change and plugging in wake it again.
 * Timers are unref'd and never hold the process open. The decisions live in
 * resource-monitor-core.ts, which is unit-tested.
 */
import { app, BrowserWindow, powerMonitor } from "electron";
import { cpus, freemem, totalmem } from "os";
import type { ResourceBudget } from "./resource-budget";
import {
  availableMemoryBytes,
  BudgetController,
  describeBudget,
  nextSampleDelayMs,
  normalizeThermal,
  nudgeDelayMs,
  readOverrides,
  SAMPLE_ACTIVE_MS,
  shouldSample,
  sumWorkingSetBytes,
  type MonitorSample,
  type Thermal,
} from "./resource-monitor-core";

type Handle = (channel: string, fn: (event: unknown, ...args: any[]) => unknown) => void; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface BudgetSink {
  setResourceBudget(b: ResourceBudget): void;
}

export interface ResourceMonitorDeps {
  /** The IPC gate's handle, so resource:get-budget refuses foreign senders. */
  handle: Handle;
  /** True while sync is transferring or scanning. */
  isSyncActive: () => boolean;
}

export interface ResourceMonitor {
  current(): ResourceBudget;
  /** Give the engine the current budget now, and every change from here on. */
  attachEngine(engine: BudgetSink): void;
  /**
   * Something that reads the budget just woke up (a window shown, sync
   * started, the engine forked, power plugged in): sample soon, re-arming
   * the timer if it had stopped.
   */
  nudge(): void;
  stop(): void;
}

function anyWindowVisible(): boolean {
  return BrowserWindow.getAllWindows().some((w) => !w.isDestroyed() && w.isVisible() && !w.isMinimized());
}

export function startResourceMonitor(deps: ResourceMonitorDeps): ResourceMonitor {
  const overrides = readOverrides(process.env);
  const controller = new BudgetController({ totalMemBytes: totalmem(), cpuCount: cpus().length }, overrides);
  let engine: BudgetSink | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  // The thermal state, kept from the change event; seeded from the getter,
  // which exists on macOS only.
  let thermal: Thermal | undefined;
  try {
    thermal = normalizeThermal((powerMonitor as { getCurrentThermalState?: () => unknown }).getCurrentThermalState?.());
  } catch {
    thermal = undefined;
  }

  console.log(
    `[resource] ${describeBudget(controller.budget)} mem=${Math.round(controller.facts.totalMemBytes / 1024 ** 3)}GB cpus=${controller.facts.cpuCount}` +
      (overrides.pressure ? ` (forced pressure ${overrides.pressure})` : "") +
      (overrides.tier ? ` (forced tier ${overrides.tier})` : ""),
  );

  deps.handle("resource:get-budget", () => controller.budget);

  const publish = (b: ResourceBudget): void => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send("resource:budget-changed", b);
    }
    try {
      engine?.setResourceBudget(b);
    } catch (err) {
      console.error("[resource] engine budget update failed:", err);
    }
  };

  const readBattery = (): boolean | undefined => {
    try {
      return powerMonitor.isOnBatteryPower();
    } catch {
      return undefined;
    }
  };

  const readAvailable = (): number => {
    let info: Electron.SystemMemoryInfo | null = null;
    try {
      info = process.getSystemMemoryInfo();
    } catch {
      info = null;
    }
    return availableMemoryBytes(info, process.platform, freemem());
  };

  const takeSample = (onBattery: boolean | undefined): MonitorSample => ({
    appWorkingSetBytes: sumWorkingSetBytes(app.getAppMetrics()),
    availableMemBytes: readAvailable(),
    onBattery,
    thermal,
  });

  const readSyncActive = (): boolean => {
    try {
      return deps.isSyncActive();
    } catch {
      return false;
    }
  };

  const schedule = (ms: number): void => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(tick, ms);
    timer.unref?.();
  };

  function tick(): void {
    timer = null;
    if (stopped) return;
    const state = { windowVisible: anyWindowVisible(), syncActive: readSyncActive(), onBattery: readBattery() };
    if (shouldSample(state)) {
      try {
        const sample = takeSample(state.onBattery);
        const obs = controller.observe(sample);
        if (obs.changed) {
          console.log(`[resource] budget changed: ${describeBudget(obs.budget, sample)}`);
          publish(obs.budget);
        }
      } catch (err) {
        console.error("[resource] sample failed:", err);
      }
    }
    const next = nextSampleDelayMs(state);
    if (next !== null) schedule(next);
  }

  const nudge = (): void => {
    if (stopped) return;
    const ms = nudgeDelayMs(timer !== null);
    if (ms !== null) schedule(ms);
  };

  const onThermal = (a: unknown, b?: unknown): void => {
    // Electron 43 passes one details object; older versions passed (event, state).
    const next = normalizeThermal(b ?? (a as { state?: unknown } | null)?.state);
    if (!next || next === thermal) return;
    thermal = next;
    schedule(0);
  };
  try {
    powerMonitor.on("thermal-state-change", onThermal as never);
  } catch {
    // not supported on this platform
  }
  // Unplugging needs nothing (a hidden app on battery stops sampling at its
  // next tick); plugging in may be what lets a stopped monitor run again.
  const onAc = (): void => nudge();
  try {
    powerMonitor.on("on-ac", onAc);
  } catch {}

  // First sample off the startup path; startup itself runs on the device
  // budget, which needs no sample.
  schedule(SAMPLE_ACTIVE_MS);

  const stop = (): void => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
    try {
      powerMonitor.removeListener("thermal-state-change", onThermal as never);
      powerMonitor.removeListener("on-ac", onAc);
    } catch {}
  };
  app.once("will-quit", stop);

  return {
    current: () => controller.budget,
    attachEngine(e) {
      engine = e;
      e.setResourceBudget(controller.budget);
    },
    nudge,
    stop,
  };
}
