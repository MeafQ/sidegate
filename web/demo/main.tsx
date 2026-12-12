import { resetDemo } from "./shim.mjs"

void import("../src/main.tsx")

const mount = document.getElementById("demo-badge")
const params = new URLSearchParams(window.location.search)
if (mount && !params.has("clean")) {
  const bar = document.createElement("div")
  bar.className = "fixed right-3 bottom-3 z-50 flex items-center gap-2 rounded-full border border-border bg-card/95 px-3 py-1.5 text-xs text-card-foreground shadow-lg backdrop-blur"
  bar.setAttribute("role", "status")
  bar.innerHTML = `
    <span class="size-2 rounded-full bg-primary shrink-0"></span>
    <span class="font-medium">Interactive demo</span>
    <span class="text-muted-foreground max-sm:hidden">· Changes stay in your browser</span>
    <button type="button" data-reset class="rounded-md border border-border px-2 py-0.5 text-[11px] font-medium hover:bg-accent cursor-pointer">Reset</button>
    <a href="https://github.com/MeafQ/sidegate" target="_blank" rel="noopener noreferrer" class="rounded-md border border-border px-2 py-0.5 text-[11px] font-medium hover:bg-accent">GitHub</a>
    <button type="button" data-close aria-label="Hide demo notice" class="text-muted-foreground hover:text-foreground px-1 text-sm leading-none cursor-pointer">×</button>
  `
  bar.querySelector("[data-reset]")?.addEventListener("click", () => resetDemo())
  bar.querySelector("[data-close]")?.addEventListener("click", () => bar.remove())
  mount.appendChild(bar)
}
