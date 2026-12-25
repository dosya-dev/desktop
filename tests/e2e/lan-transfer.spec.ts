import { test, expect, navigateTo } from "../fixtures";

/**
 * LAN Transfer's entry points.
 *
 * The room card used to render an EMPTY code: the page read
 * `room_code` off a response that says `roomCode`, so the span that should
 * hold it had no text child and no other device could ever join. Nothing
 * failed - no console error, no failed request - which is why it survived.
 * The first test is that regression, and it asserts on the code's actual
 * text rather than on the card being present.
 *
 * What these CANNOT cover: the peer connection itself. Two Electron windows
 * in one Playwright worker share a network namespace but still need real ICE
 * to pair, and the handshake, framing and routing are covered without a
 * browser in src/renderer/lib/lan-peer.test.ts. A genuine transfer needs two
 * machines on one LAN.
 */

test.describe("LAN Transfer", () => {
  test("choosing the other computer shows the code the API returned, and waits", async ({ appPage }) => {
    await navigateTo(appPage, "/lan-transfer");
    if (process.env.SHOTS) await appPage.screenshot({ path: `${process.env.SHOTS}/lan-first.png` });
    await appPage.getByTestId("share-with-computer").click();

    await expect(appPage.getByTestId("room-code")).toHaveText("K7MPX-4QR2B", { timeout: 10_000 });
    await expect(appPage.getByRole("button", { name: "Copy code" })).toBeVisible();
    // Until a peer actually connects the page must say so - it used to claim
    // "Device connected! Ready to transfer." off a local flag that nothing
    // but the join request had set.
    await expect(appPage.getByText("Waiting for the other computer")).toBeVisible();
    await expect(appPage.getByText("Drop files to send")).toBeHidden();
    if (process.env.SHOTS) await appPage.screenshot({ path: `${process.env.SHOTS}/lan-computer.png` });
  });

  test("the connect button stays disabled until a whole code is entered", async ({ appPage }) => {
    await navigateTo(appPage, "/lan-transfer");
    await appPage.getByTestId("share-with-computer").click();

    const connect = appPage.getByRole("button", { name: "Connect", exact: true });
    await expect(connect).toBeDisabled();

    const code = appPage.getByRole("textbox", { name: "Type the code from the other computer here" });
    await code.fill("k7mpx");
    await expect(connect).toBeDisabled();

    await code.fill("k7mpx 4qr2b");
    await expect(code).toHaveValue("K7MPX-4QR2B");
    await expect(connect).toBeEnabled();
  });
});
