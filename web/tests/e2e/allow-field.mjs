import { fading, opened } from "./page-harness.mjs"

/** A Network connection's card of `bridge`, and what others have all of, a line each. */
export const networkCard = (dialog, bridge) => dialog.locator(`[data-slot=network-card][data-bridge="${bridge}"]`)
/** A listener's box of allowed clients, or a network card's (the first card's with no `bridge`): its + button, or all of it while empty. */
export const allowBox = (dialog, bridge) => (bridge ? networkCard(dialog, bridge) : dialog).locator("[data-part=matches]").first()
export const chips = (dialog) => dialog.locator(":is([data-slot=allow-box], [data-slot=network-box], [data-slot=scope-rest]) [data-chip]")
/** The open list's row for all of its network. */
export const wholeNetwork = (page) => opened(page).getByRole("option", { name: /^(Whole network|Вся сеть)/ })
/** A Network connection's chips, each after its card's name, and those under the cards by themselves. */
export const shares = (dialog) => dialog.locator("[data-slot=network-cards]").evaluate((cards) => {
  const words = (el) => el.innerText.replace(/\s+/g, " ").trim()
  return [
    ...[...cards.querySelectorAll("[data-slot=network-card]")].flatMap((card) => [...card.querySelectorAll("[data-chip]")].map((chip) => `${card.getAttribute("aria-label")} ${words(chip)}`)),
    ...[...cards.parentElement.querySelectorAll("[data-slot=scope-rest] [data-chip]")].map(words),
  ]
})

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

/** Types or pastes `text` into the box, `bridge`'s where the gateway has several networks. */
export async function addAllow(page, dialog, text, bridge) {
  await allowBox(dialog, bridge).click()
  const input = opened(page).locator("[cmdk-input]")
  if (text.includes("\n")) await pasteAllow(page, text)
  else {
    await input.fill(text)
    await input.press("Enter")
  }
  await closePicker(page)
}

/** Takes these networks whole, each by a press on its bar. */
export async function chooseMore(dialog, ...bridges) {
  for (const bridge of bridges) await networkCard(dialog, bridge).locator("button[data-span=free]").first().click()
}

/** Leaves a Network connection's dialog on these networks alone, each of them whole. */
export async function chooseWhole(dialog, ...bridges) {
  for (let left = await chips(dialog).count(); left > 0; left = await chips(dialog).count()) await chips(dialog).first().locator("[data-part=remove-match]").click()
  await chooseMore(dialog, ...bridges)
}
