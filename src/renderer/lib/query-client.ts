import { QueryClient, type Query } from "@tanstack/react-query";
import { ApiError } from "./api-client";
import { currentBudget, subscribeBudget } from "./resource-budget";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: (failureCount, error) => {
        // Don't retry on 401 (unauthorized) or 403 (forbidden)
        if (error instanceof ApiError && [401, 403].includes(error.status)) {
          return false;
        }
        return failureCount < 2;
      },
      // Moving between pages should be instant. It was not: every page's data
      // went stale after 30s, so a normal back-and-forth re-fetched over the
      // network and showed a spinner for something already on screen a moment
      // earlier. Cached data is still revalidated in the background - this
      // changes how long it is trusted to paint immediately, not how fresh it
      // eventually becomes.
      staleTime: 5 * 60_000,
      // Survives navigating away and back. Comes from the resource budget
      // (10 min on an ordinary machine, less on a small one or under memory
      // pressure) so inactive lists of 10k files do not sit in memory for half
      // an hour. Kept at least as long as staleTime where the budget allows:
      // evicting at the moment data goes stale throws away the copy that makes
      // the return trip instant.
      gcTime: currentBudget().queryGcTimeMs,
      // A desktop window loses and regains focus constantly - alt-tab, the
      // browser hand-off during OAuth, the file dialog, any notification. Each
      // one refetched every mounted query at once, which is the stall that
      // showed up as "sometimes it takes time". Reconnect still refetches, and
      // mutations still invalidate what they touch.
      refetchOnWindowFocus: false,
      // refetchOnMount is left at its default (true), which only refetches when
      // the data is actually stale. Turning it off would mean a page opened
      // half an hour later still painted the old copy with nothing scheduled to
      // correct it.
    },
    mutations: {
      retry: false,
      // An action runs now or fails now. Held back while offline (the default),
      // it would run by itself later, at a moment nobody chose, and until then
      // the screen says nothing.
      networkMode: "always",
    },
  },
});

/**
 * Follow the resource budget: a new gcTime applies to queries created from
 * now on, and elevated or critical memory pressure drops every inactive
 * query at once instead of waiting for its timer.
 */
export function shrinkInactiveQueries(): void {
  queryClient.removeQueries({ type: "inactive" });
}

/**
 * While memory pressure is not normal, a query is removed as soon as its last
 * observer lets go, instead of sitting out its gcTime. `setDefaultOptions`
 * only reaches queries created afterwards and react-query keeps the LONGEST
 * gcTime a query was ever given, so without this a list opened before the
 * pressure rose would stay in memory for its full ordinary 10 minutes.
 *
 * The check waits a tick: a remount (a key change, a route that unmounts and
 * mounts the same query) removes the observer and adds it straight back, and
 * that must not throw the data away.
 */
export function evictUnobservedUnderPressure(
  client: QueryClient,
  pressure: () => string,
  defer: (fn: () => void) => void = (fn) => setTimeout(fn, 0),
): () => void {
  const cache = client.getQueryCache();
  return cache.subscribe((event) => {
    if (event.type !== "observerRemoved") return;
    if (pressure() === "normal") return;
    const query: Query = event.query;
    defer(() => {
      if (query.getObserversCount() > 0 || pressure() === "normal") return;
      if (cache.get(query.queryHash) === query) cache.remove(query);
    });
  });
}

evictUnobservedUnderPressure(queryClient, () => currentBudget().pressure);

subscribeBudget((b) => {
  const prev = queryClient.getDefaultOptions();
  queryClient.setDefaultOptions({ ...prev, queries: { ...prev.queries, gcTime: b.queryGcTimeMs } });
  if (b.pressure !== "normal") shrinkInactiveQueries();
});
