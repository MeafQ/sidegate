import "./shim"
import { mount } from "@/app"
import { DemoNotice } from "./notice"

const clean = new URLSearchParams(window.location.search).has("clean")
mount({ notice: clean ? null : <DemoNotice /> })
