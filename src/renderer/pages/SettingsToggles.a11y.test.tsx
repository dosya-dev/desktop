// The on/off rows in Workspace settings and Sync settings are switches a
// screen reader can name and read the state of: role="switch", aria-checked,
// named by the visible label and described by the helper line under it.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Toggle } from "./SettingsPage";
import { PrefToggle } from "./SyncPage";

type ToggleProps = { label: string; description: string; checked: boolean; onChange: (v: boolean) => void };

describe.each([
  ["SettingsPage Toggle", Toggle],
  ["SyncPage PrefToggle", PrefToggle],
] as [string, (p: ToggleProps) => ReactElement][])("%s", (_name, Component) => {
  let root: Root | null = null;
  let container: HTMLDivElement;

  beforeAll(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    container.remove();
  });

  function Harness({ onChange }: { onChange: (v: boolean) => void }) {
    const [on, setOn] = useState(false);
    return (
      <Component
        label="Require 2FA for all members"
        description="Members must turn on two-factor sign-in."
        checked={on}
        onChange={(v) => {
          onChange(v);
          setOn(v);
        }}
      />
    );
  }

  const textOf = (ids: string | null) =>
    (ids ?? "")
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ");

  it("is a named switch that reports and flips its state", async () => {
    const onChange = vi.fn();
    await act(async () => {
      root = createRoot(container);
      root.render(<Harness onChange={onChange} />);
    });
    const sw = container.querySelector<HTMLButtonElement>('[role="switch"]');
    expect(sw).not.toBeNull();
    expect(sw!.type).toBe("button");
    expect(sw!.getAttribute("aria-checked")).toBe("false");
    expect(textOf(sw!.getAttribute("aria-labelledby"))).toBe("Require 2FA for all members");
    expect(textOf(sw!.getAttribute("aria-describedby"))).toBe("Members must turn on two-factor sign-in.");

    await act(async () => sw!.click());
    expect(onChange).toHaveBeenCalledWith(true);
    expect(sw!.getAttribute("aria-checked")).toBe("true");
  });

  it("gives two rows on one screen their own names", async () => {
    await act(async () => {
      root = createRoot(container);
      root.render(
        <>
          <Component label="One" description="First" checked={false} onChange={() => {}} />
          <Component label="Two" description="Second" checked onChange={() => {}} />
        </>,
      );
    });
    const [a, b] = container.querySelectorAll('[role="switch"]');
    expect(textOf(a.getAttribute("aria-labelledby"))).toBe("One");
    expect(textOf(b.getAttribute("aria-labelledby"))).toBe("Two");
    expect(b.getAttribute("aria-checked")).toBe("true");
  });
});
