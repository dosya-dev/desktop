import { describe, it, expect, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { OriginBadge } from "./OriginBadge";
import { originLabel } from "@/lib/file-type";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => { if (root) act(() => root!.unmount()); container?.remove(); root = null; container = null; });
function html(origin: string | null) {
  if (root) act(() => root!.unmount());
  container?.remove();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(<OriginBadge origin={origin} />); });
  return container.innerHTML;
}

describe("OriginBadge", () => {
  it("shows a backup the server completed exactly like a mobile upload", () => {
    const arrival = html("arrival");
    expect(arrival).toContain("Mobile");
    expect(arrival).toContain("<svg");
    expect(arrival).toBe(html("mobile"));
  });

  it("names it Mobile in the Origin column", () => {
    expect(originLabel("arrival")).toBe(originLabel("mobile"));
    expect(originLabel("surprise")).toBe("-");
  });

  it("shows nothing for web, legacy and unknown origins", () => {
    for (const origin of ["web", null, "surprise"]) expect(html(origin)).toBe("");
  });
});
