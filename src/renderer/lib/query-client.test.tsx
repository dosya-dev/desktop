import { describe, it, expect } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { evictUnobservedUnderPressure } from "./query-client";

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
