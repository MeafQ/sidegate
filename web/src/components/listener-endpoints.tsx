/* A listener's addresses, network by network, each with its own Copy: in its tile's popover and in its settings.
 *
 * Slots: a row to each network, [dot · network · bridge][its fault 0..1] over [address:port · Copy] for each address the bridge has, or
 * No address.
 * Variant predicate: a network that doesn't listen is red with its fault, though the rest do; one not heard from yet says nothing.
 * Worst-case fit: a name and an address wrap anywhere, and a fault takes a line of its own where it doesn't fit beside the name. */
import { useRef } from "react"
import { CopyIconButton } from "@/components/copy-button"
import { DotMark, Quiet, ToneNote } from "@/components/status"
import { NetworksWords } from "@/components/tile"
import { t } from "@/lib/i18n"
import type { HostInterface } from "@/lib/schema"
import { endpointAt, endpointFault, networksLabel, type Listener } from "@/lib/slots"

function Endpoint({ text }: { text: string }) {
  const field = useRef<HTMLSpanElement>(null)
  return (
    <span data-slot="listener-address" className="flex min-w-0 items-center gap-1 pl-3.5">
      <bdi ref={field} dir="ltr" className="min-w-0 wrap-anywhere tabular-nums select-all">{text}</bdi>
      <CopyIconButton text={text} label={t("copy.label", { what: text })} field={field} />
    </span>
  )
}

export function ListenerEndpoints({ slot, host }: { slot: Listener; host: readonly HostInterface[] }) {
  return (
    <ul data-slot="listener-endpoints" aria-label={t("listener.addresses")} className="flex min-w-0 flex-col gap-2">
      {(slot.endpoints ?? []).map((row) => {
        const fault = endpointFault(slot, row)
        const name = networksLabel(host, [row.bridge])
        return (
          <li key={row.bridge} data-bridge={row.bridge} data-ready={row.ready} className="flex min-w-0 flex-col gap-1">
            <span className="flex min-w-0 flex-wrap items-center justify-between gap-x-3">
              <span className="flex min-w-0 items-center gap-1.5">
                <DotMark decorative look={{ fill: fault !== null ? { kind: "status", status: "failed" } : row.ready ? { kind: "rated", rating: "good" } : { kind: "noClient" }, words: name, pulse: false }} />
                <span className="min-w-0 font-medium wrap-anywhere"><NetworksWords host={host} bridges={[row.bridge]} /></span>
              </span>
              {fault !== null && <ToneNote tone="bad"><span>{fault}</span></ToneNote>}
            </span>
            {row.addresses.length === 0 ? <Quiet className="pl-3.5">{t("listener.noAddress")}</Quiet>
              : row.addresses.map((address) => <Endpoint key={address} text={endpointAt(address, slot.ingress.port)} />)}
          </li>
        )
      })}
    </ul>
  )
}
