// Sync-engine audit (2026-12-27/28): runs only the zz-audit-*.test.ts gap tests. Not in the app suite.
import { defineConfig } from "vitest/config";
import base from "./vitest.config";
const b = base as any;
export default defineConfig({
  ...b,
  test: { ...b.test, include: ["src/main/sync/zz-audit-phase2.audit.ts", "src/main/sync/zz-audit-phase3.audit.ts", "src/main/sync/zz-audit-phase8.audit.ts"], environment: "node", testTimeout: 90_000, hookTimeout: 60_000 },
});
