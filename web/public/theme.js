/* Puts the theme next-themes keeps on the page before anything is drawn, so a light page never opens dark. It is a file because the
 * daemon's policy runs no inline script. Its colours are app-shell.tsx's THEME_COLORS. */
{
  let theme = null
  try { theme = localStorage.getItem("theme") } catch { /* no storage: the page opens dark */ }
  if (theme === "system") theme = matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark"
  const light = theme === "light"
  const root = document.documentElement
  if (light) root.classList.replace("dark", "light")
  root.style.colorScheme = light ? "light" : "dark"
  document.querySelector('meta[name="theme-color"]').content = light ? "#ffffff" : "#0a0a0a"
}
