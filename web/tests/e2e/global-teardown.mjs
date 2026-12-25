// A file of its own, since Playwright runs a teardown globalSetup returns only once the build is through.
export { removeBuild as default } from "./global-setup.mjs"
