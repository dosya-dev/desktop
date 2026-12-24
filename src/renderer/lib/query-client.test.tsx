import { describe, it, expect } from "vitest";
import { MutationObserver, QueryClient, QueryObserver, onlineManager } from "@tanstack/react-query";
import { evictUnobservedUnderPressure, queryClient } from "./query-client";

function setup(level: string) {
  let pressure = level;
  const deferred: Array<() => void> = [];
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: 10 * 60_000 } } });
  const stop = evictUnobservedUnderPressure(client, () => pressure, (fn) => deferred.push(fn));
  const observe = (key: string) => {
    client.setQueryData([key], { rows: 1 });
    const obs = new QueryObserver(client, { queryKey: [key], queryFn: () => ({ rows: 1 }), staleTime: Infinity });
    return obs.subscribe(() => {});
  };
  const runDeferred = () => deferred.splice(0).forEach((f) => f());
  return { client, observe, runDeferred, stop, setPressure: (p: string) => { pressure = p; } };
}

describe("query eviction under memory pressure", () => {
  it("removes a query once its last observer leaves while pressure is up", () => {
    const { client, observe, runDeferred } = setup("elevated");
    const off = observe("files");
    off();
    runDeferred();
    expect(client.getQueryData(["files"])).toBeUndefined();
  });

  it("keeps it under normal pressure, for its gcTime", () => {
    const { client, observe, runDeferred } = setup("normal");
    observe("files")();
    runDeferred();
    expect(client.getQueryData(["files"])).toEqual({ rows: 1 });
  });

  it("keeps a query that was observed again before the check ran (a remount)", () => {
    const { client, observe, runDeferred } = setup("critical");
    const off = observe("files");
    off();
    observe("files");
    runDeferred();
    expect(client.getQueryData(["files"])).toEqual({ rows: 1 });
  });
});

describe("an action while offline", () => {
  it("fails at once and is not run later", async () => {
    let calls = 0;
    onlineManager.setOnline(false);
    try {
      const action = new MutationObserver(queryClient, { mutationFn: async () => { calls++; throw new TypeError("Failed to fetch"); } });
      await expect(action.mutate()).rejects.toThrow("Failed to fetch");
      onlineManager.setOnline(true);
      await new Promise((r) => setTimeout(r, 0));
      expect(calls).toBe(1);
    } finally {
      onlineManager.setOnline(true);
    }
  });
});
