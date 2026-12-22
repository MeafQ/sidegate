import { mount } from "@/app"
import { demoTransport, keepLinksLocal } from "./daemon"
import { DemoNotice } from "./notice"

keepLinksLocal()
const clean = new URLSearchParams(window.location.search).has("clean")
void mount({ notice: clean ? null : <DemoNotice />, transport: demoTransport })
