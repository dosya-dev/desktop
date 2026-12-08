import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";

const active = vi.hoisted(() => ({ id: "ws_a" }));
vi.mock("@/lib/workspace-context", () => ({ useWorkspace: () => ({ active: { id: active.id } }) }));
vi.mock("react-router-dom", async (importOriginal) => ({ ...(await importOriginal<typeof import("react-router-dom")>()), useNavigate: () => vi.fn() }));
// Only which of intro or browser shows is in scope here.
vi.mock("@/components/vault/VaultBrowser", () => ({ VaultBrowser: () => <div data-testid="vault-browser" /> }));
vi.mock("@/components/vault/RecoveryKeyModal", () => ({ RecoveryKeyModal: () => null }));
vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-client")>();
  return { ...actual, apiBase: () => "http://api.test" };
});

const { VaultPage } = await import("./VaultPage");
const { useVault } = await import("@/lib/vault/store");

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root; let host: HTMLDivElement;
beforeEach(() => {
  localStorage.clear();
  active.id = "ws_a";
  useVault.setState({ status: "unlocked", hasIdentity: true, error: null, busy: false });
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
});
afterEach(() => { act(() => { root.unmount(); }); host.remove(); });

describe("Vault page, already unlocked", () => {
  it("a workspace new to this device shows the intro, and Continue opens the Vault", async () => {
    await act(async () => { root.render(<VaultPage />); });
    expect(host.querySelector('[data-testid="vault-intro"]')).not.toBeNull();
    const button = host.querySelector('[data-testid="vault-intro-continue"]') as HTMLButtonElement;
    expect(button.textContent).toBe("Continue");
    await act(async () => { button.click(); });
    expect(host.querySelector('[data-testid="vault-browser"]')).not.toBeNull();
    expect(localStorage.getItem("dosya.vault.introSeen:ws_a")).toBe("1");
  });

  it("switching to another new workspace shows it again; a seen one goes straight in", async () => {
    localStorage.setItem("dosya.vault.introSeen:ws_a", "1");
    await act(async () => { root.render(<VaultPage />); });
    expect(host.querySelector('[data-testid="vault-browser"]')).not.toBeNull();
    active.id = "ws_b";
    await act(async () => { root.render(<VaultPage />); });
    expect(host.querySelector('[data-testid="vault-intro"]')).not.toBeNull();
  });
});
