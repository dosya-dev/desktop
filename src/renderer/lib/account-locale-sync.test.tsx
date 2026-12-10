import { beforeEach, describe, expect, it, vi } from "vitest";

const put = vi.fn(async (..._args: unknown[]) => ({ ok: true }));
vi.mock("./api-client", () => ({ api: { put: (...args: unknown[]) => put(...args) } }));

let locale = "en";
const listeners = new Set<() => void>();
vi.mock("./i18n", () => ({
  currentLocale: () => locale,
  onLocaleChange: (fn: () => void) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
}));

import { __resetAccountLocaleSync, startAccountLocaleSync } from "./account-locale-sync";

const switchTo = (l: string) => {
  locale = l;
  for (const fn of listeners) fn();
};

beforeEach(() => {
  put.mockClear();
  __resetAccountLocaleSync();
  listeners.clear();
  locale = "en";
});

describe("desktop account locale sync", () => {
  it("sends the app language when the account has another one", () => {
    locale = "de";
    const stop = startAccountLocaleSync({ id: "u_1", preferred_language: "en" });
    expect(put).toHaveBeenCalledWith("/api/me/language", { locale: "de" });
    stop();
  });

  it("sends nothing when the account already has it", () => {
    locale = "ko";
    const stop = startAccountLocaleSync({ id: "u_1", preferred_language: "ko" });
    expect(put).not.toHaveBeenCalled();
    stop();
  });

  it("sends on every switch, once per language, and stops when told", () => {
    const stop = startAccountLocaleSync({ id: "u_1", preferred_language: "en" });
    switchTo("ar");
    switchTo("ar");
    expect(put).toHaveBeenCalledTimes(1);
    stop();
    switchTo("he");
    expect(put).toHaveBeenCalledTimes(1);
  });
});
