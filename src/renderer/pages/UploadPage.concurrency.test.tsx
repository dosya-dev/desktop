import { describe, it, expect } from "vitest";
import { maxConcurrentUploads } from "@/lib/upload-queue";
import { computeBudget } from "../../main/resource-budget";

const GiB = 1024 ** 3;

describe("files uploading at once", () => {
  it("follow the budget's transfer ceiling, between 1 and 3", () => {
    expect(maxConcurrentUploads(computeBudget({ totalMemBytes: 16 * GiB, cpuCount: 8 }).transferCeiling)).toBe(3);
    expect(maxConcurrentUploads(computeBudget({ totalMemBytes: 16 * GiB, cpuCount: 8 }, "elevated").transferCeiling)).toBe(3);
    expect(maxConcurrentUploads(computeBudget({ totalMemBytes: 4 * GiB, cpuCount: 2 }, "elevated").transferCeiling)).toBe(1);
    expect(maxConcurrentUploads(computeBudget({ totalMemBytes: 16 * GiB, cpuCount: 8 }, "critical").transferCeiling)).toBe(1);
    expect(maxConcurrentUploads(0)).toBe(1);
  });
});
