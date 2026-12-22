import { fading, opened } from "./page-harness.mjs"

/** A listener's one box of clients, or a Network connection's box on `network`, the only one it is on unless a test says which. */
export const allowBox = (dialog, network = ".+") => dialog.getByRole("button", { name: new RegExp(`^(Allowed clients|Clients on ${network})$`) })
export const chips = (dialog) => dialog.locator("[data-slot=allow-box] [data-chip]")
export const scopeBlock = (dialog, bridge) => dialog.locator(`[data-slot=scope-block][data-bridge="${bridge}"]`)
/** Takes a network no other connection has a part of from Whole network to Selected. */
export const pickSome = (dialog, network = ".+") => dialog.getByRole("radiogroup", { name: new RegExp(`^Clients on ${network}$`) }).getByRole("radio", { name: "Selected", exact: true }).click()

export async function pasteAllow(page, text) {
  await opened(page).locator("[cmdk-input]").evaluate((input, value) => {
    const data = new DataTransfer()
    data.setData("text", value)
    input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }))
  }, text)
}

export async function addAllow(page, dialog, text, network) {
  await allowBox(dialog, network).click()
  const input = opened(page).locator("[cmdk-input]")
  if (text.includes("\n")) await pasteAllow(page, text)
  else {
    await input.fill(text)
    await input.press("Enter")
  }
  await page.keyboard.press("Escape")
  await fading(page).waitFor({ state: "detached" })
}
