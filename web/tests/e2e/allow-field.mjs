import { fading, opened } from "./page-harness.mjs"

export const allowBox = (dialog) => dialog.getByRole("button", { name: "Allowed clients", exact: true })
export const chips = (dialog) => dialog.locator("[data-slot=allow-box] [data-chip]")

export async function pasteAllow(page, text) {
  await opened(page).locator("[cmdk-input]").evaluate((input, value) => {
    const data = new DataTransfer()
    data.setData("text", value)
    input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }))
  }, text)
}

export async function addAllow(page, dialog, text) {
  await allowBox(dialog).click()
  const input = opened(page).locator("[cmdk-input]")
  if (text.includes("\n")) await pasteAllow(page, text)
  else {
    await input.fill(text)
    await input.press("Enter")
  }
  await page.keyboard.press("Escape")
  await fading(page).waitFor({ state: "detached" })
}
