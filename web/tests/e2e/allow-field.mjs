import { fading, opened } from "./page-harness.mjs"

/** A listener's box of allowed clients, or a Network connection's of networks and clients: its + button, or all of it while empty. */
export const allowBox = (dialog) => dialog.getByRole("button", { name: /^(Allowed clients|Networks & clients|Сети и клиенты)$/, includeHidden: true })
export const chips = (dialog) => dialog.locator("[data-slot=allow-box] [data-chip]")
/** A network's tab in the open popover, and whether it is taken whole. */
export const networkTab = (page, bridge) => opened(page).locator(`[role=tab][data-bridge="${bridge}"]`)
export const wholeNetwork = (page) => opened(page).getByRole("button", { name: /^(Whole network|Вся сеть)$/ })

export async function pasteAllow(page, text) {
  await opened(page).locator("[cmdk-input]").evaluate((input, value) => {
    const data = new DataTransfer()
    data.setData("text", value)
    input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }))
  }, text)
}

/** Closes the open popover and waits until it has faded. */
export async function closePicker(page) {
  await page.keyboard.press("Escape")
  await fading(page).waitFor({ state: "detached" })
}

/** Types or pastes `text` into the box, on `bridge`'s tab where the gateway has several networks. */
export async function addAllow(page, dialog, text, bridge) {
  await allowBox(dialog).click()
  if (bridge) await networkTab(page, bridge).click()
  const input = opened(page).locator("[cmdk-input]")
  if (text.includes("\n")) await pasteAllow(page, text)
  else {
    await input.fill(text)
    await input.press("Enter")
  }
  await closePicker(page)
}

/** Leaves a Network connection's dialog on these networks alone, each of them whole. */
export async function chooseWhole(page, dialog, ...bridges) {
  for (let left = await chips(dialog).count(); left > 0; left = await chips(dialog).count()) await chips(dialog).first().locator("[data-part=remove-match]").click()
  await allowBox(dialog).click()
  await opened(page).locator("[data-slot=scope-map]").waitFor()
  const tabs = await opened(page).getByRole("tab").count() > 0
  for (const bridge of bridges) {
    if (tabs) await networkTab(page, bridge).click()
    await wholeNetwork(page).click()
  }
  await closePicker(page)
}
