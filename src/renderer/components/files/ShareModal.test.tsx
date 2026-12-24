// "Remove photo metadata" (API migration 0183) on the desktop share dialog.
// Ticked, the request carries `strip_metadata: true`; untouched, the field is
// absent so an ordinary link is byte-for-byte what it was before the option.
// Rendered with react-dom/client directly, like LoginPage.test.tsx.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";

const { post, get } = vi.hoisted(() => ({
  post: vi.fn(async () => ({ ok: true, link: { url: "https://dosya.dev/s/tok" } })),
  get: vi.fn(async (_path: string): Promise<unknown> => ({ ok: true, excluded_count: 0 })),
}));
vi.mock("@/lib/api-client", () => ({
  api: { post, get },
  ApiError: class extends Error {},
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/ipc", () => ({ ipc: {} }));
// The dialog reads the effective plan off the /api/me user (Free locks the
// longer expiries). Paid by default so the metadata tests see the old dialog.
const auth = vi.hoisted(() => ({ planId: "pro" as string }));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { plan: { id: auth.planId } } }) }));

import { toast } from "sonner";
import { ApiError } from "@/lib/api-client";
import { ShareModal, initialExpiryDays, type ShareTarget } from "./ShareModal";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  post.mockClear();
  get.mockReset();
  get.mockImplementation(async () => ({ ok: true, excluded_count: 0 }));
  auth.planId = "pro";
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null;
  container = null;
});

async function open() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<ShareModal open target={{ kind: "file", fileIds: ["f1"] }} name="beach.jpg" onClose={() => {}} />);
  });
}

const button = (text: string) =>
  [...document.body.querySelectorAll("button")].find((b) => b.textContent?.trim() === text)!;

async function click(el: Element) {
  await act(async () => { (el as HTMLElement).click(); await Promise.resolve(); await Promise.resolve(); });
}

function sentBody(): Record<string, unknown> {
  expect(post).toHaveBeenCalledTimes(1);
  return (post.mock.calls[0] as unknown as [string, Record<string, unknown>])[1];
}

describe("ShareModal - remove photo metadata", () => {
  it("sends strip_metadata: true when the box is ticked", async () => {
    await open();
    await click(button("By link"));
    await click(button("Advanced options"));
    const box = document.body.querySelector('[data-testid="strip-metadata"]') as HTMLInputElement;
    expect(box, "strip-metadata checkbox").toBeTruthy();
    await click(box);
    await click(button("Generate link"));
    expect(sentBody().strip_metadata).toBe(true);
  });

  it("sends no strip_metadata when the box is untouched", async () => {
    await open();
    await click(button("By link"));
    await click(button("Advanced options"));
    await click(button("Generate link"));
    expect(sentBody()).not.toHaveProperty("strip_metadata");
  });
});

describe("ShareModal - Free plan expiry cap", () => {
  const HINT = "Free plan links last up to 7 days.";
  const trigger = () => document.body.querySelector('[data-testid="share-expiry-trigger"]') as HTMLButtonElement;
  const listbox = () => document.body.querySelector('[role="listbox"]') as HTMLElement | null;
  const row = (label: string) =>
    [...document.body.querySelectorAll('[role="option"]')].find((o) => o.textContent?.trim() === label) as HTMLElement;
  const hint = () => document.body.querySelector('[data-testid="free-expiry-hint"]');
  const key = async (el: Element, k: string) => {
    await act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })); });
  };

  it("puts a lock on every row past 7 days, and says why with a See plans link", async () => {
    auth.planId = "free";
    await open();
    expect(trigger().textContent).toContain("7 days");
    await click(trigger());
    for (const label of ["Never", "30 days", "90 days"]) {
      expect(row(label).getAttribute("aria-disabled"), label).toBe("true");
      expect(row(label).title).toBe(HINT);
      expect(row(label).querySelector('[data-testid="expiry-lock"]'), `${label} lock`).toBeTruthy();
    }
    for (const label of ["1 day", "7 days"]) {
      expect(row(label).getAttribute("aria-disabled"), label).toBeNull();
      expect(row(label).querySelector('[data-testid="expiry-lock"]'), `${label} lock`).toBeNull();
    }
    expect(row("7 days").getAttribute("aria-selected")).toBe("true");
    expect(hint()?.textContent).toContain(HINT);
    expect(hint()?.querySelector("button")?.textContent).toBe("See plans");
  });

  it("does not pick a locked row by click or by keyboard", async () => {
    auth.planId = "free";
    await open();
    await click(trigger());
    await click(row("30 days"));
    expect(listbox(), "a locked row leaves the list open").toBeTruthy();
    expect(row("7 days").getAttribute("aria-selected")).toBe("true");
    // From 7 days, ArrowDown has nowhere pickable to go; Enter keeps 7 days.
    await key(listbox()!, "ArrowDown");
    await key(listbox()!, "Enter");
    expect(listbox()).toBeNull();
    expect(trigger().textContent).toContain("7 days");
  });

  it("moves with the arrow keys, picks with Enter and closes on Escape", async () => {
    await open();
    await key(trigger(), "ArrowDown");
    expect(listbox()).toBeTruthy();
    await key(listbox()!, "ArrowDown");
    await key(listbox()!, "Enter");
    expect(trigger().textContent).toContain("30 days");
    await click(trigger());
    await key(listbox()!, "Escape");
    expect(listbox()).toBeNull();
    expect(trigger().textContent).toContain("30 days");
  });

  it("refuses a locked expiry picked before the plan was known, instead of sending it to be cut to 7 days", async () => {
    await open();
    await click(button("By link"));
    await click(trigger());
    await click(row("30 days"));
    auth.planId = "free";
    // Re-render with the plan now Free; the 30-day pick is still held.
    await act(async () => {
      root!.render(<ShareModal open target={{ kind: "file", fileIds: ["f1"] }} name="beach.jpg" onClose={() => {}} />);
    });
    await click(button("Generate link"));
    expect(post).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(HINT);
  });

  it("leaves a paid plan's rows unlocked with no hint", async () => {
    await open();
    await click(trigger());
    expect(document.body.querySelectorAll('[role="option"][aria-disabled="true"]').length).toBe(0);
    expect(document.body.querySelectorAll('[data-testid="expiry-lock"]').length).toBe(0);
    expect(hint()).toBeNull();
  });
});

// What was typed is used or refused, never left out: a share without it is
// more open, or reaches fewer people, than the one that was asked for.
describe("ShareModal - what was typed is never left out", () => {
  const setValue = (el: HTMLInputElement, value: string) =>
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
  const type = (el: HTMLInputElement, value: string) => act(async () => {
    setValue(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const key = (el: Element, k: string) => act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); });
  const leave = (el: Element) => act(async () => { el.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
  /**
   * A paste as the browser does it: the event, then the text put in the field
   * (line breaks as spaces) and an input event that says so. "unseen" is one
   * whose event does not reach the page: the input event names the text too,
   * here only then, so that both are tried.
   */
  const paste = async (el: HTMLInputElement, text: string, where: "end" | "start" | "over" = "end", how: "paste" | "drop" | "unseen" = "paste") => {
    if (how !== "unseen") {
      const e = new Event(how, { bubbles: true, cancelable: true });
      Object.defineProperty(e, how === "drop" ? "dataTransfer" : "clipboardData", { value: { getData: () => text } });
      await act(async () => { el.dispatchEvent(e); });
      if (e.defaultPrevented) return;
    }
    await act(async () => {
      const had = where === "over" ? "" : el.value;
      setValue(el, (where === "start" ? text + had : had + text).replace(/\n/g, " ").trim());
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: how === "drop" ? "insertFromDrop" : "insertFromPaste", data: how === "unseen" ? text : null }));
    });
  };
  const emailField = () => document.body.querySelector('input[type="email"]') as HTMLInputElement;
  const passwordField = () => document.body.querySelector('input[type="password"]') as HTMLInputElement;
  const titleField = () => [...document.body.querySelectorAll("label")].find((l) => l.textContent === "Title (optional)")!.control as HTMLInputElement;
  const people = () => [...document.body.querySelectorAll('button[aria-label="Remove recipient"]')].map((b) => b.parentElement!.textContent);
  const alert = () => document.body.querySelector('[role="alert"]')?.textContent;
  const isNoAddress = (text: string) => `"${text}" is not a valid email address`;

  it("makes no link with only spaces typed as the password", async () => {
    await open();
    await click(button("By link"));
    await click(button("Advanced options"));
    await type(passwordField(), "    ");
    await click(button("Generate link"));
    expect(post).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Password must be at least 8 characters");
  });

  it("mails no link with only spaces typed as the password", async () => {
    await open();
    await type(emailField(), "ada@example.com");
    await key(emailField(), "Enter");
    await click(button("Advanced options"));
    await type(passwordField(), "    ");
    await click(button("Send"));
    expect(post).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Password must be at least 8 characters");
  });

  it("does not send to the others while one address is mistyped, names it, and sends to all once it is right", async () => {
    await open();
    await type(emailField(), "ada@example.com");
    await key(emailField(), "Enter");
    await type(emailField(), "grace@example");
    await key(emailField(), "Enter");
    expect(emailField().value).toBe("grace@example");
    expect(document.body.textContent).toContain('"grace@example" is not a valid email address');
    await leave(emailField());
    button("Send").focus();
    await click(button("Send"));
    expect(post).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('"grace@example" is not a valid email address');
    expect(document.activeElement).toBe(emailField());

    await type(emailField(), "grace@example.com");
    await key(emailField(), "Enter");
    expect(document.body.textContent).not.toContain("is not a valid email address");
    await click(button("Send"));
    expect(sentBody().emails).toEqual(["ada@example.com", "grace@example.com"]);
  });

  it("sends to an address that is still in the field", async () => {
    await open();
    await type(emailField(), "Ada@Example.com");
    await click(button("Send"));
    expect(sentBody().emails).toEqual(["ada@example.com"]);
  });

  it("adds every address of a pasted list, once each, and keeps what is not one", async () => {
    await open();
    await paste(emailField(), "ada@example.com\nGrace@example.com, ada@example.com; joan@example");
    expect(people()).toEqual(["ada@example.com", "grace@example.com"]);
    expect(emailField().value).toBe("joan@example");
    await click(button("Send"));
    expect(post).not.toHaveBeenCalled();
  });

  // People paste what they have: rows of a sheet, a list, a line of a letter.
  it.each([
    ["two columns of a sheet", "Ada Lovelace\tada@example.com\nGrace Hopper\tgrace@example.com"],
    ["contacts from a mail app", "Ada Lovelace <Ada@example.com>, grace@example.com <grace@example.com>"],
    ["contacts with the last name first", '"Lovelace, Ada" <ada@example.com>; "Hopper, Grace" <grace@example.com>'],
    ["a list with bullets", "\u2022 ada@example.com\n\u2022 grace@example.com"],
    ["a list with glued dashes", "-ada@example.com\n\u2013grace@example.com"],
    ["a list with little pictures", "\u2709\ufe0fada@example.com \ud83d\udce7grace@example.com"],
    ["a numbered list", "1. ada@example.com\n2) grace@example.com"],
    ["a sentence", "ada@example.com and grace@example.com."],
    ["names with the address in brackets", "Ada (ada@example.com), Grace (grace@example.com)"],
    ["addresses in quotes", "'ada@example.com' <ada@example.com>; 'grace@example.com'"],
    ["addresses with their link", "ada@example.com<mailto:ada@example.com> mailto:grace@example.com"],
    ["bold text", "*ada@example.com* **grace@example.com**"],
    ["a table drawn with lines", "| Ada | ada@example.com |\n|Grace|grace@example.com|"],
    ["fields with a label", "Email:ada@example.com SMTP:grace@example.com"],
    ["addresses with a note behind them", "ada@example.com(work), grace@example.com[home]\u2026"],
    ["names with an at sign", 'Ada @ Work <ada@example.com>, "Grace @ Home" <grace@example.com>'],
    ["a contact card that brings hidden marks", "\u202aada@example.com\u202c; \ufeffgrace@\u200bexample.com"],
    ["a Chinese list", "\u90ae\u7bb1\uff1aada@example.com\uff0c\u5f20\u4e09\uff08grace@example.com\uff09\u3002"],
    ["a Japanese list", "\u30fbada@example.com\u3001\n\u30fbgrace@example.com"],
    ["an address with the wide at sign", "ada@example.com\u3001\u82b1\u5b50 grace\uff20example.com"],
    ["a list with numbers in circles", "\u2460ada@example.com \u2461grace@example.com"],
    ["an Arabic list", "\u0622\u062f\u0627 \u200eada@example.com\u200e\u060c \u063a\u0631\u064a\u0633 grace@example.com\u061b"],
    ["a Hebrew sentence", "\u05e2\u05d3\u05d4 \u2066ada@example.com\u2069 \u05d5\u05d2\u05dd \u200fgrace@example.com\u200f."],
    ["addresses with a slash between them", "ada@example.com/ /grace@example.com"],
    ["a list with wide numbers", "\uff11\uff0eada@example.com 2\uff0egrace@example.com"],
    ["addresses in curved quotes", "\u2018ada@example.com\u2019; \u201cgrace@example.com\u201d"],
    ["a sentence with a genitive", "ada@example.com\u2019s sister is grace@example.com!"],
    ["signatures with a name on another service", "Ada Lovelace\nada@example.com\n@adalovelace\n\nGrace\ngrace@example.com | @grace@mastodon.example"],
    ["signatures with a link to a profile", "ada@example.com\nhttps://www.youtube.com/@ada.lovelace\ngrace@example.com\ntiktok.com/@grace.hopper"],
    ["names on another service before them", "@ada ada@example.com, @grace: grace@example.com"],
  ])("sends to every address in %s, whatever else was pasted with them", async (_what, text) => {
    await open();
    await paste(emailField(), text);
    expect(people()).toEqual(["ada@example.com", "grace@example.com"]);
    expect(emailField().value).toBe("");
    await click(button("Send"));
    expect(sentBody().emails).toEqual(["ada@example.com", "grace@example.com"]);
  });

  it("treats a list dropped on the field like a pasted one", async () => {
    await open();
    await paste(emailField(), "Ada Lovelace <ada@example.com>", "end", "drop");
    expect(people()).toEqual(["ada@example.com"]);
    expect(emailField().value).toBe("");
    await type(emailField(), "Joan");
    await paste(emailField(), "grace@example.com", "end", "drop");
    expect(people()).toEqual(["ada@example.com", "grace@example.com"]);
    expect(emailField().value).toBe("Joan");
  });

  // Glued together, two pieces of text are the address of somebody else.
  it.each([
    ["behind a name", "Ada", "end"],
    ["in front of a name", "Ada", "start"],
    ["behind a mistyped address", "ada@example", "end"],
    ["in front of a mistyped address", "ada@example", "start"],
    ["behind a name on another service", "@adalovelace", "end"],
    ["behind the first half of an address", "ada@", "end"],
  ] as const)("never runs an address together that is pasted %s", async (_what, had, where) => {
    await open();
    await type(emailField(), had);
    await paste(emailField(), "grace@example.com", where);
    expect(people()).toEqual(["grace@example.com"]);
    expect(emailField().value).toBe(had);
    await click(button("Send"));
    expect(post).not.toHaveBeenCalled();
    expect(alert()).toBe(isNoAddress(had));
  });

  it("never runs what is left of one paste together with the next", async () => {
    await open();
    await paste(emailField(), "Ada Lovelace");
    await paste(emailField(), "ada.lovelace@example.com");
    expect(people()).toEqual(["ada.lovelace@example.com"]);
    expect(emailField().value).toBe("Ada Lovelace");
    await paste(emailField(), "Joan\tjoan@example", "over");
    expect(emailField().value).toBe("joan@example");
    await paste(emailField(), "Grace\tgrace@example.com");
    expect(people()).toEqual(["ada.lovelace@example.com", "grace@example.com"]);
    expect(emailField().value).toBe("joan@example");
  });

  it("never runs two addresses together when the page is not told of the paste", async () => {
    await open();
    await type(emailField(), "Ada");
    await paste(emailField(), "grace@example.com", "end", "unseen");
    expect(people()).toEqual(["grace@example.com"]);
    expect(emailField().value).toBe("Ada");
    await paste(emailField(), "joan@example.com ", "start", "unseen");
    expect(people()).toEqual(["grace@example.com", "joan@example.com"]);
    expect(emailField().value).toBe("Ada");
    // The field alone would not tell which "Ada" was there before.
    await paste(emailField(), "Ada@example.com", "start", "unseen");
    expect(people()).toEqual(["grace@example.com", "joan@example.com", "ada@example.com"]);
    expect(emailField().value).toBe("Ada");
    await paste(emailField(), "Ada Lovelace <ada.lovelace@example.com>", "over", "unseen");
    expect(people()).toEqual(["grace@example.com", "joan@example.com", "ada@example.com", "ada.lovelace@example.com"]);
    expect(emailField().value).toBe("");
  });

  it.each([
    ["one part of the domain missing", "joan@example"],
    ["nothing behind the at sign", "joan@"],
    ["nothing before the at sign", "@example.com"],
    ["two at signs", "joan@@example.com"],
    ["spaces in it", "joan @ example.com"],
    ["two addresses run together", "joan@example.com/grace@example.com"],
    ["several people before one domain", "{joan,grace}@example.com", "@example.com"],
    ["a lone at sign before a place", "CTO @ Example.io"],
  ])("keeps a pasted address with %s, names it, and does not send to the others without it", async (_what, word, left = word) => {
    await open();
    await paste(emailField(), `Ada\tada@example.com\nJoan\t${word}`);
    expect(people()).toEqual(["ada@example.com"]);
    expect(emailField().value).toBe(left);
    await click(button("Send"));
    expect(post).not.toHaveBeenCalled();
    expect(alert()).toBe(isNoAddress(left));
  });

  it.each([
    ["signs", "_ada.l+news-1@mail.example.com"],
    ["an apostrophe", "pat.o'brien@example.com"],
    ["a hyphen that does not break", "ada\u2011maria@example.com", "ada-maria@example.com"],
    ["the escapes of a text program", "ada\\_maria\\-jo@example.com", "ada_maria-jo@example.com"],
    // The field turns a typed one into the same: a private link compares letter by letter.
    ["letters of another language in its domain", "info@b\u00fccher.example.com", "info@xn--bcher-kva.example.com"],
    ["a middle dot in its domain", "info@col\u00b7legi.cat", "info@xn--collegi-xma.cat"],
  ])("takes a pasted address with %s", async (_what, pasted, address = pasted) => {
    await open();
    await paste(emailField(), `Pat O'Brien <${pasted}>`);
    expect(people()).toEqual([address]);
    await click(button("Send"));
    expect(sentBody().emails).toEqual([address]);
  });

  // Cut at such a sign, what is left is an address too: the one of somebody
  // else. Left whole, it is refused and nobody gets the wrong mail.
  it.each([
    ["a curved apostrophe", "pat.o\u2019brien@example.com"],
    ["an accent as the apostrophe", "pat.o\u00b4brien@example.com"],
    ["a dash as the hyphen", "ada\u2013maria@example.com"],
    ["a long dash", "ada\u2014maria@example.com"],
    ["a bar as the hyphen", "ada\u2015maria@example.com"],
    ["a bullet as the hyphen", "ada\u2043maria@example.com"],
    ["a heavy minus", "ada\u2796maria@example.com"],
    ["a hyphen that is seen only at the end of a line", "ada\u00admaria@example.com"],
    ["a tie below", "ada\u203fmaria@example.com"],
    ["a wide hyphen", "ada\uff0dmaria@example.com"],
    ["a wide low line", "ada\uff3fmaria@example.com"],
    ["a wide full stop", "ada\uff0emaria@example.com"],
    ["a Chinese full stop", "ada\u3002maria@example.com"],
    ["a hyphen at the end of the line", "ada@physics.uni-"],
    ["a low line on both sides", "_ada@example.com_"],
    ["its end cut off", "ada@example.co\u2026"],
    ["its end cut off with dots", "ada@example.co..."],
    ["its beginning cut off", "\u2026maria@example.com"],
    ["its beginning hidden", "***maria@example.com"],
    ["a name tied on", "Ada\u2014ada@example.com"],
    ["a name before it and only an unseen mark between", "Ada\u200bada@example.com"],
    ["a number before it and only an unseen mark between", "1.\u200fada@example.com"],
  ])("does not cut a pasted address with %s, and sends nothing", async (_what, address) => {
    await open();
    await paste(emailField(), `Joan joan@example.com, ${address}`);
    expect(people()).toEqual(["joan@example.com"]);
    expect(emailField().value).toBe(address);
    // A click on Send leaves the field first.
    await leave(emailField());
    await click(button("Send"));
    expect(post).not.toHaveBeenCalled();
    expect(alert()?.toLowerCase()).toBe(isNoAddress(address).toLowerCase());
  });

  it("takes a pasted link to a profile for no address", async () => {
    await open();
    await paste(emailField(), "https://www.youtube.com/@ada.lovelace");
    expect(people()).toEqual([]);
    expect(emailField().value).toBe("https://www.youtube.com/@ada.lovelace");
    await leave(emailField());
    await click(button("Send"));
    expect(post).not.toHaveBeenCalled();
    expect(alert()).toBe(isNoAddress("https://www.youtube.com/@ada.lovelace"));
  });

  it("keeps pasted text that has no address in it, and a word that was typed before the paste", async () => {
    await open();
    await paste(emailField(), "\u202aLovelace, Ada (London)\u202c");
    expect(people()).toEqual([]);
    expect(emailField().value).toBe("Lovelace, Ada (London)");
    await type(emailField(), "joan");
    await paste(emailField(), "Ada <ada@example.com> ", "start");
    expect(people()).toEqual(["ada@example.com"]);
    expect(emailField().value).toBe("joan");
    await click(button("Send"));
    expect(post).not.toHaveBeenCalled();
  });

  it("names only the beginning of a long text that has no address in it", async () => {
    await open();
    await paste(emailField(), "dear all ".repeat(500));
    await click(button("Send"));
    expect(post).not.toHaveBeenCalled();
    expect(alert()).toMatch(/^"dear all dear all [a-z ]{40,80}\u2026" is not a valid email address$/);
  });

  it("replaces a mistyped address when the right one is pasted over it", async () => {
    await open();
    await type(emailField(), "ada@exmaple.com");
    await paste(emailField(), "ada@example.com", "over");
    expect(people()).toEqual(["ada@example.com"]);
    expect(emailField().value).toBe("");
  });

  it("does not bring back a word that was pasted over", async () => {
    await open();
    await type(emailField(), "Ada");
    await paste(emailField(), "Ada Lovelace <ada@example.com>", "over");
    expect(people()).toEqual(["ada@example.com"]);
    expect(emailField().value).toBe("");
    await click(button("Send"));
    expect(sentBody().emails).toEqual(["ada@example.com"]);
  });

  it.each([
    ["ada.maria", "@example.com", "end"],
    ["ada.maria@", "example.com", "end"],
    ["ada.maria@example", ".com", "end"],
    ["ada", ".maria@example.com", "end"],
    ["@example.com", "ada.maria", "start"],
    ["example.com", "ada.maria@", "start"],
  ] as const)('puts the two halves of an address together: typed "%s", pasted "%s"', async (typed, pasted, where) => {
    await open();
    await type(emailField(), typed);
    await paste(emailField(), pasted, where);
    await leave(emailField());
    expect(people()).toEqual(["ada.maria@example.com"]);
    expect(emailField().value).toBe("");
  });

  describe("says so at the field", () => {
    const advanced = () => button("Advanced options");
    const isOpen = () => advanced().getAttribute("aria-expanded") === "true";
    const trigger = () => document.body.querySelector('[data-testid="share-expiry-trigger"]') as HTMLButtonElement;
    /** What a screen reader reads out with the field. */
    const describedBy = (el: Element) => (el.getAttribute("aria-describedby") ?? "").split(" ").filter(Boolean)
      .map((id) => document.getElementById(id)?.textContent);
    const expectRefused = (el: HTMLElement, message: string) => {
      expect(post).not.toHaveBeenCalled();
      expect(alert()).toBe(message);
      expect(document.activeElement).toBe(el);
      expect(describedBy(el)).toEqual([message]);
    };
    const PASSWORD = "Password must be at least 8 characters";

    it.each([["only spaces", "    "], ["a short one", "short"]])("opens the options for a password of %s", async (_what, value) => {
      await open();
      await click(button("By link"));
      await click(advanced());
      await type(passwordField(), value);
      await click(advanced());
      expect(isOpen()).toBe(false);
      await click(button("Generate link"));
      expect(isOpen()).toBe(true);
      expectRefused(passwordField(), PASSWORD);
      expect(passwordField().getAttribute("aria-invalid")).toBe("true");
      expect(passwordField().value).toBe(value);
    });

    it("goes back to the field each time the button is pressed, until it changes", async () => {
      await open();
      await click(button("By link"));
      await click(advanced());
      await type(passwordField(), "short");
      await click(button("Generate link"));
      button("Generate link").focus();
      await click(button("Generate link"));
      expectRefused(passwordField(), PASSWORD);
      await type(titleField(), "Beach day");
      expect(alert()).toBe(PASSWORD);
      await type(passwordField(), "long enough");
      expect(alert()).toBeUndefined();
      expect(passwordField().hasAttribute("aria-invalid")).toBe(false);
      expect(passwordField().hasAttribute("aria-describedby")).toBe(false);
      await click(button("Generate link"));
      expect(sentBody()).toMatchObject({ password: "long enough", title: "Beach day" });
    });

    it("names the recipients field when it is empty, or an address was refused on Enter", async () => {
      await open();
      await click(button("Send"));
      expectRefused(emailField(), "Add at least one email address.");
      expect(emailField().getAttribute("aria-invalid")).toBe("true");
      await type(emailField(), "ada@example");
      expect(alert()).toBeUndefined();
      await key(emailField(), "Enter");
      expectRefused(emailField(), '"ada@example" is not a valid email address');
    });

    it("names the recipients field for an address in the list that the server would not take", async () => {
      await open();
      await type(emailField(), "ada@example.com");
      await key(emailField(), "Enter");
      await type(emailField(), "grace@example..com");
      await key(emailField(), "Enter");
      expect(people()).toEqual(["ada@example.com", "grace@example..com"]);
      await click(button("Send"));
      expectRefused(emailField(), isNoAddress("grace@example..com"));
      await click(document.body.querySelectorAll('button[aria-label="Remove recipient"]')[1]!);
      expect(alert()).toBeUndefined();
      await click(button("Send"));
      expect(sentBody().emails).toEqual(["ada@example.com"]);
    });

    it("goes to the expiry when the plan does not have it", async () => {
      await open();
      await click(button("By link"));
      await click(trigger());
      await click([...document.body.querySelectorAll('[role="option"]')].find((o) => o.textContent?.trim() === "30 days")!);
      auth.planId = "free";
      await act(async () => {
        root!.render(<ShareModal open target={{ kind: "file", fileIds: ["f1"] }} name="beach.jpg" onClose={() => {}} />);
      });
      await click(button("Generate link"));
      expectRefused(trigger(), "Free plan links last up to 7 days.");
      await click(trigger());
      await click([...document.body.querySelectorAll('[role="option"]')].find((o) => o.textContent?.trim() === "1 day")!);
      expect(alert()).toBeUndefined();
    });

    it("marks no field for what the server refuses, says it aloud, and leaves the focus alone", async () => {
      post.mockRejectedValueOnce(new (ApiError as unknown as new (m: string) => Error)("This file is fully locked and cannot be shared"));
      await open();
      await click(button("By link"));
      button("Generate link").focus();
      await click(button("Generate link"));
      expect(alert()).toBe("This file is fully locked and cannot be shared");
      expect(document.activeElement).toBe(button("Generate link"));
      expect(document.body.querySelector("[aria-invalid]")).toBeNull();
    });

    it("sends everything that was set in the options after they are closed", async () => {
      await open();
      await type(emailField(), "ada@example.com");
      await key(emailField(), "Enter");
      await click(advanced());
      await type(passwordField(), "long enough");
      await type(titleField(), "Beach day");
      await click(document.body.querySelector('[data-testid="strip-metadata"]')!);
      await click(advanced());
      expect(passwordField()).toBeNull();
      await click(button("Send"));
      expect(sentBody()).toMatchObject({ emails: ["ada@example.com"], password: "long enough", title: "Beach day", strip_metadata: true });
    });
  });

  it("makes a link whatever is left in the recipients field", async () => {
    await open();
    await type(emailField(), "ada@example");
    await key(emailField(), "Enter");
    await click(button("By link"));
    expect(document.body.textContent).not.toContain("is not a valid email address");
    await click(button("Generate link"));
    expect(sentBody()).not.toHaveProperty("emails");
  });

  it("sends the title with a link", async () => {
    await open();
    await click(button("By link"));
    await click(button("Advanced options"));
    await type(titleField(), "  Beach day ");
    await click(button("Generate link"));
    expect(sentBody().title).toBe("Beach day");
  });

  it("sends the title with a share by email", async () => {
    await open();
    await type(emailField(), "ada@example.com");
    await key(emailField(), "Enter");
    await click(button("Advanced options"));
    await type(titleField(), "Beach day");
    await click(button("Send"));
    expect(sentBody().title).toBe("Beach day");
  });

  it("sends no title when the field is blank", async () => {
    await open();
    await click(button("By link"));
    await click(button("Advanced options"));
    await type(titleField(), "   ");
    await click(button("Generate link"));
    expect(sentBody()).not.toHaveProperty("title");
  });
});

// The dialog can be closed while a request runs, and opened again for another
// item. The answer for the first one must leave the second dialog alone. Some
// pages keep one dialog, others build one for each opening.
describe.each([["one dialog for every opening", true], ["a new dialog for each opening", false]])("ShareModal - closed before the answer came, %s", (_what, keeps) => {
  type Item = { target: ShareTarget; name: string };
  const A: Item = { target: { kind: "file", fileIds: ["fa"] }, name: "a.pdf" };
  const B: Item = { target: { kind: "file", fileIds: ["fb"] }, name: "b.pdf" };
  const LINK_A = "https://dosya.dev/s/of-a";
  const LINK_B = "https://dosya.dev/s/of-b";
  const LOCKED = "This file is fully locked and cannot be shared";
  let show!: (item: Item | null) => Promise<void>;
  let waiting: { path: string; body: Record<string, unknown>; answer: (r: unknown) => Promise<void> }[] = [];
  const copied = vi.fn<(text: string) => Promise<void>>(async () => {});

  beforeEach(async () => {
    waiting = [];
    copied.mockClear();
    for (const f of [toast.success, toast.error, toast.info]) vi.mocked(f).mockClear();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: copied } });
    post.mockImplementation(((path: string, body: Record<string, unknown>) => new Promise((resolve) => {
      waiting.push({ path, body, answer: (r) => act(async () => { resolve(r); await Promise.resolve(); await Promise.resolve(); }) });
    })) as unknown as () => Promise<{ ok: true; link: { url: string } }>);
    let setItem!: (item: Item | null) => void;
    function Host() {
      const [item, set] = useState<Item | null>(null);
      setItem = set;
      if (!keeps && !item) return null;
      return <ShareModal open={!!item} target={item?.target ?? null} name={item?.name ?? ""} onClose={() => set(null)} />;
    }
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => { root!.render(<Host />); });
    show = (item) => act(async () => { setItem(item); });
  });
  afterEach(() => {
    post.mockImplementation(async () => ({ ok: true, link: { url: "https://dosya.dev/s/tok" } }));
    Reflect.deleteProperty(navigator, "clipboard");
  });

  const dialog = () => document.body.querySelector('[role="dialog"]');
  const type = (selector: string, value: string) => act(async () => {
    const el = document.body.querySelector<HTMLInputElement>(selector)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });

  it("shows and copies no link of the first item in the dialog of the second", async () => {
    await show(A);
    await click(button("By link"));
    await click(button("Generate link"));
    await click(button("Cancel"));
    await show(B);
    await click(button("By link"));
    await waiting[0].answer({ ok: true, link: { url: LINK_A } });
    expect(dialog()!.textContent).toContain("b.pdf");
    expect(dialog()!.textContent).not.toContain(LINK_A);
    expect(copied).not.toHaveBeenCalled();
    // The link of the first item does exist now, and that is said.
    expect(vi.mocked(toast.info).mock.calls).toEqual([["Link created", { description: "a.pdf" }]]);

    await click(button("Generate link"));
    expect(waiting[1].path).toBe("/api/files/fb/share");
    await waiting[1].answer({ ok: true, link: { url: LINK_B } });
    expect(dialog()!.textContent).toContain(LINK_B);
    expect(copied.mock.calls).toEqual([[LINK_B]]);
  });

  it("keeps the second dialog open with what was typed into it once the first share is sent", async () => {
    await show(A);
    await type('input[type="email"]', "ada@example.com");
    await click(button("Send"));
    await click(button("Cancel"));
    await show(B);
    await type('input[type="email"]', "grace@example.com");
    await click(button("Advanced options"));
    await type('input[type="password"]', "correct horse");
    await waiting[0].answer({ ok: true });
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(dialog()!.textContent).toContain("b.pdf");
    await click(button("Send"));
    expect(waiting).toHaveLength(2);
    expect(waiting[1].path).toBe("/api/files/fb/share-email");
    expect(waiting[1].body).toMatchObject({ emails: ["grace@example.com"], password: "correct horse" });
    await waiting[1].answer({ ok: true });
    expect(dialog()).toBeNull();
  });

  it.each([["By email", "Send"], ["By link", "Generate link"]])("says outside the dialog that a share %s failed, and leaves the second one as it is", async (tab, send) => {
    await show(A);
    await type('input[type="email"]', "ada@example.com");
    await click(button(tab));
    await click(button(send));
    await click(button("Cancel"));
    await show(B);
    await click(button("By link"));
    await click(button("Generate link"));
    await waiting[0].answer({ ok: false, error: LOCKED });
    expect(vi.mocked(toast.error).mock.calls).toEqual([["a.pdf", { description: LOCKED }]]);
    expect(dialog()!.querySelector('[role="alert"]')).toBeNull();
    expect(button("Generate link")).toBeUndefined();
    await waiting[1].answer({ ok: true, link: { url: LINK_B } });
    expect(dialog()!.textContent).toContain(LINK_B);
  });

  it("starts the next dialog without the link that came after the first was closed", async () => {
    await show(A);
    await click(button("By link"));
    await click(button("Generate link"));
    await click(button("Cancel"));
    await waiting[0].answer({ ok: true, link: { url: LINK_A } });
    if (keeps) expect(copied.mock.calls).toEqual([[LINK_A]]);
    await show(B);
    expect(dialog()!.textContent).not.toContain(LINK_A);
    expect(button("Send")).toBeTruthy();
  });
});

// Settings audit 2026-11-30: the desktop window always opened on 7 days and
// sent nothing for "Never", so the workspace's default expiry was ignored on
// open and then silently applied to a link the user set to never expire.
describe("initialExpiryDays", () => {
  it("falls back to 7 days with no workspace default", () => {
    expect(initialExpiryDays(null, false)).toBe("7");
    expect(initialExpiryDays(undefined, false)).toBe("7");
    expect(initialExpiryDays(0, false)).toBe("7");
  });
  it("selects the preset that matches the workspace default", () => {
    expect(initialExpiryDays(30, false)).toBe("30");
    expect(initialExpiryDays(1, false)).toBe("1");
    expect(initialExpiryDays(90, false)).toBe("90");
  });
  it("takes the longest preset that does not outlast a default between presets", () => {
    expect(initialExpiryDays(14, false)).toBe("7");
    expect(initialExpiryDays(365, false)).toBe("90");
  });
  it("never opens a Free user on a locked option", () => {
    expect(initialExpiryDays(30, true)).toBe("7");
    expect(initialExpiryDays(1, true)).toBe("1");
  });
});

describe("ShareModal - workspace default expiry", () => {
  const trigger = () => document.body.querySelector('[data-testid="share-expiry-trigger"]') as HTMLButtonElement;
  const row = (label: string) =>
    [...document.body.querySelectorAll('[role="option"]')].find((o) => o.textContent?.trim() === label) as HTMLElement;

  async function openIn(workspaceId: string) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<ShareModal open target={{ kind: "file", fileIds: ["f1"] }} name="beach.jpg" workspaceId={workspaceId} onClose={() => {}} />);
    });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  }

  it("opens on the workspace's default_share_expiry_days", async () => {
    get.mockImplementation(async (path: string) =>
      path.includes("/settings") ? { ok: true, settings: { default_share_expiry_days: 30 } } : { ok: true, excluded_count: 0 });
    await openIn("ws_1");
    expect(get).toHaveBeenCalledWith("/api/workspaces/ws_1/settings");
    expect(trigger().textContent).toContain("30 days");
  });

  it("keeps 7 days when the workspace has no settings row", async () => {
    get.mockImplementation(async (path: string) =>
      path.includes("/settings") ? { ok: true, settings: null } : { ok: true, excluded_count: 0 });
    await openIn("ws_1");
    expect(trigger().textContent).toContain("7 days");
  });

  it("sends Never as expires_in_days: 0, so the workspace default does not replace it", async () => {
    await open();
    await click(button("By link"));
    await click(trigger());
    await click(row("Never"));
    await click(button("Generate link"));
    const body = sentBody();
    expect(body.expires_in_days).toBe(0);
    expect(body).not.toHaveProperty("expires_at");
  });
});
