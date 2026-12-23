import { fading, opened } from "./page-harness.mjs"

/** A Network connection's row of `bridge`, or its blank one with none; its network picker; and its button that removes it. */
export const networkRow = (dialog, bridge) => dialog.locator(bridge ? `[data-slot=network-row][data-bridge="${bridge}"]` : "[data-slot=network-row]:not([data-bridge])")
export const networkPicker = (dialog, bridge) => networkRow(dialog, bridge).getByRole("combobox")
export const removeRow = (dialog, bridge) => networkRow(dialog, bridge).locator("[data-part=remove-network]")
export const addNetwork = (dialog) => dialog.locator("[data-slot=network-add]")
/** A listener's box of allowed clients, or a network's (the first one's with no `bridge`): its + button, or all of it while empty. */
export const allowBox = (dialog, bridge) => (bridge ? networkRow(dialog, bridge) : dialog).locator("[data-part=matches]").first()
export const chips = (dialog) => dialog.locator(":is([data-slot=allow-box], [data-slot=network-box], [data-slot=scope-rest]) [data-chip]")
/** The open list's row for all clients of its network, the current one while it has them. */
export const wholeNetwork = (page) => opened(page).getByRole("option", { name: /^(All clients|Все клиенты)/ })
/** A Network connection's chips, each after its network's name, and those under the rows by themselves; for a network with none, what
 * its empty box says it takes, and nothing where that is no one. */
export const shares = (dialog) => dialog.locator("[data-slot=network-rows]").evaluate((list) => {
  const words = (el) => el.innerText.replace(/\s+/g, " ").trim()
  const said = (row) => {
    const chips = [...row.querySelectorAll("[data-chip]")].map(words)
    const empty = chips.length > 0 ? "" : words(row.querySelector("[data-part=matches] > span"))
    return /^(All clients|Все клиенты)$/.test(empty) ? [empty] : chips
  }
  return [
    ...[...list.querySelectorAll("[data-slot=network-row][data-bridge]")].flatMap((row) => said(row).map((what) => `${row.getAttribute("aria-label")} ${what}`)),
    ...[...list.parentElement.querySelectorAll("[data-slot=scope-rest] [data-chip]")].map(words),
  ]
})

/** Puts the row of `from`, or the blank one, on the network `to`. */
export async function pickNetwork(dialog, to, from) {
  const page = dialog.page()
  await networkPicker(dialog, from).click()
  await opened(page).locator(`[cmdk-item][data-value="${to}"]`).click()
  await fading(page).waitFor({ state: "detached" })
  await networkRow(dialog, to).waitFor()
}

/** Gives each of these networks a row, unless it has one. */
export async function withNetworks(dialog, ...bridges) {
  for (const bridge of bridges) {
    if (await networkRow(dialog, bridge).count()) continue
    if (!(await networkRow(dialog).count())) await addNetwork(dialog).click()
    await pickNetwork(dialog, bridge)
  }
}

export async function pasteAllow(page, text) {
  await opened(page).locator("[cmdk-input]").evaluate((input, value) => {
    const data = new DataTransfer()
    data.setData("text", value)
    input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }))
  }, text)
}

/** The bar at the head of an open list of clients or a chip's editor, and its parts: free, mine or taken. */
export const bar = (page) => page.locator("[data-slot=popover-content][data-state=open] [data-slot=subnet-bar]")
export const part = (page, whose) => bar(page).locator(`[data-span=${whose}]`)
/** Opens the clients of `bridge` and presses a part of its bar, the first one free, mine, or named so. */
export async function pressPart(page, dialog, bridge, which) {
  await allowBox(dialog, bridge).click()
  await (["free", "mine"].includes(which) ? part(page, which).first() : bar(page).getByRole("button", { name: which, exact: true })).click()
  await closePicker(page)
}

/** Closes the open popover and waits until it has faded. */
export async function closePicker(page) {
  await page.keyboard.press("Escape")
  await fading(page).waitFor({ state: "detached" })
}

/** Types or pastes `text` into the box, `bridge`'s where the gateway has several networks. */
export async function addAllow(page, dialog, text, bridge) {
  if (bridge) await withNetworks(dialog, bridge)
  await allowBox(dialog, bridge).click()
  const input = opened(page).locator("[cmdk-input]")
  if (text.includes("\n")) await pasteAllow(page, text)
  else {
    await input.fill(text)
    await input.press("Enter")
  }
  await closePicker(page)
}

/** Takes these networks: each whole, or all that is left of it. */
export async function chooseMore(dialog, ...bridges) {
  const page = dialog.page()
  await withNetworks(dialog, ...bridges)
  for (const bridge of bridges) {
    await allowBox(dialog, bridge).click()
    await opened(page).locator("[data-value=whole], [data-value=rest]").click()
    await closePicker(page)
  }
}

/** Leaves a Network connection's dialog on these networks alone, each of them whole. */
export async function chooseWhole(dialog, ...bridges) {
  const extra = dialog.locator("[data-part=remove-network], [data-slot=scope-rest] [data-part=remove-match]")
  for (let left = await extra.count(); left > 0; left = await extra.count()) await extra.first().click()
  const has = await dialog.locator("[data-slot=network-row]").getAttribute("data-bridge")
  if (has !== bridges[0]) await pickNetwork(dialog, bridges[0], has)
  await chooseMore(dialog, ...bridges)
}
