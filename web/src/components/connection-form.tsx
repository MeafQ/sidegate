/* The fields and action row shared by Add connection's dialogs, and the LAN fields a listener and Network routing share. */
import { useId, type ReactNode } from "react"
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { InputGroup, InputGroupTextarea } from "@/components/ui/input-group"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { DraftActions } from "@/components/commit"
import { EntityIcon } from "@/components/entity"
import { ExitMenu } from "@/components/exit-menu"
import type { Read } from "@/components/page"
import { t } from "@/lib/i18n"
import { MAX_NAME_LENGTH, type Exit, type HostInterface, type Ingress, type ServerView, type View } from "@/lib/schema"
import { interfaceCidr, interfaceKey, isNameTaken, MAX_ALLOW, readAllow } from "@/lib/slots"
import { nameInUse, nameTooLongWords, requiredWords } from "@/lib/troubles"
import { cn } from "@/lib/utils"

/** Tinted icon badge classes per connection kind, shared by Dashboard panels and connection dialog headers. */
export const CONNECTION_BADGE: Record<Ingress["kind"], string> = {
  gateway: "bg-kind-gateway/15 text-kind-gateway",
  smartDns: "bg-kind-smartdns/15 text-kind-smartdns",
  vpnClient: "bg-kind-vpn/15 text-kind-vpn",
  proxy: "bg-kind-proxy/15 text-kind-proxy",
  forward: "bg-kind-forward/15 text-kind-forward",
}

/** Tinted 32px icon tile for a connection dialog's header, matching AlertDialog's DialogMedia. */
export function ConnectionMedia({ kind }: { kind: Ingress["kind"] }) {
  return (
    <span data-slot="dialog-media" data-kind={kind} className={cn("inline-flex size-8 shrink-0 items-center justify-center rounded-lg *:[svg:not([class*='size-'])]:size-4", CONNECTION_BADGE[kind])}>
      <EntityIcon kind={kind} />
    </span>
  )
}

/** One labelled field of the dialog, with its error under it. */
export function Labelled({ id, label, error, about, children }: { id: string; label: string; error: string | null; about?: string; children: ReactNode }) {
  return (
    <Field className="gap-1.5">
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      {children}
      {about !== undefined && error === null && <FieldDescription id={`${id}-about`}>{about}</FieldDescription>}
      {error !== null && <FieldError id={`${id}-error`}>{error}</FieldError>}
    </Field>
  )
}

/** The fields' wiring to their errors, for a screen reader. */
export const described = (id: string, error: string | null, about = false) => ({
  "aria-invalid": error !== null || undefined,
  "aria-describedby": error !== null ? `${id}-error` : about ? `${id}-about` : undefined,
})

export type ConnectionDialogProps = { view: View; servers: Map<ServerView["id"], ServerView>; list: Read<unknown>; onClose: () => void }

type ExitProps = Omit<ConnectionDialogProps, "onClose"> & {
  exit: Exit | null
  onExit: (exit: Exit) => void
  busy: boolean
  /** A refusal of the Exit, under it. */
  exitError?: string | null
}

export function ConnectionExit({ view, servers, list, exit, onExit, busy, exclude, exitError = null }: ExitProps & { exclude?: (exit: Exit) => boolean }) {
  const label = t("listener.exit")
  return (
    <Field className="gap-1.5">
      <FieldLabel asChild><span>{label}</span></FieldLabel>
      <ExitMenu value={exit} onChange={onExit} allowRoute exclude={exclude} routes={view.routes} lists={view.lists} slots={view.slots} busy={busy}
        groups={view.groups} servers={servers} sources={view.sources} builtIns={view.builtIns} list={list} label={label} className="w-full" />
      {exitError !== null && <FieldError>{exitError}</FieldError>}
    </Field>
  )
}

export function connectionNameError(name: string, view: View): string | null {
  if (!name.trim()) return requiredWords()
  if (name.length > MAX_NAME_LENGTH) return nameTooLongWords()
  return isNameTaken(name, view) ? nameInUse() : null
}

export function ConnectionFields({ name, error, onName, ...exit }: ExitProps & {
  name: string; error: string | null; onName: (name: string) => void
}) {
  const id = useId()
  return (
    <div className="grid grid-cols-1 gap-3 @min-[34rem]/field-group:grid-cols-2">
      <Labelled id={id} label={t("server.col.name")} error={error}>
        <Input id={id} maxLength={MAX_NAME_LENGTH} value={name} readOnly={exit.busy} {...described(id, error)}
          onFocus={(e) => e.target.select()} onChange={(e) => onName(e.target.value)} />
      </Labelled>
      <ConnectionExit {...exit} />
    </div>
  )
}

/** A LAN interface at one of its addresses, by UniFi's name for its network where it gives one: "Default · br0 · 192.168.1.1/24".
 * `taken` says what holds one that can't be chosen. */
export function InterfaceField({ id, label, interfaces, at, error, busy, taken, onPick }: {
  id: string; label: string; interfaces: readonly HostInterface[]; at: { name: string; address: string }; error: string | null; busy: boolean
  taken?: (at: HostInterface) => string | null; onPick: (at: HostInterface) => void
}) {
  const none = interfaces.length === 0
  return (
    <Labelled id={id} label={label} error={error} about={none ? t("listener.noInterfaces") : undefined}>
      <Select value={at.name === "" ? "" : interfaceKey(at)} disabled={busy || none}
        onValueChange={(key) => { const picked = interfaces.find((i) => interfaceKey(i) === key); if (picked) onPick(picked) }}>
        <SelectTrigger id={id} className="min-h-fit w-full py-0.5" {...described(id, error, none)}><SelectValue placeholder={t("listener.pickInterface")} /></SelectTrigger>
        <SelectContent>
          {interfaces.map((i) => {
            const holder = taken?.(i) ?? null
            const own = <><span className="font-mono">{i.name}</span><span aria-hidden className="text-muted-foreground">·</span><span className="text-muted-foreground font-mono">{interfaceCidr(i) ?? i.address}</span></>
            return (
              <SelectItem key={interfaceKey(i)} value={interfaceKey(i)} disabled={holder !== null}>
                <span className="flex min-w-0 flex-wrap gap-x-1.5 text-left wrap-anywhere whitespace-normal @max-[11rem]/field-group:text-xs">
                  {i.network && <><span>{i.network}</span><span aria-hidden className="text-muted-foreground">·</span></>}
                  {own}
                  {i.prefix === "" && <span className="text-muted-foreground">{t("listener.interfaceGone")}</span>}
                  {holder !== null && <span className="text-muted-foreground">{holder}</span>}
                </span>
              </SelectItem>
            )
          })}
        </SelectContent>
      </Select>
    </Labelled>
  )
}

/** Why an allow list as typed can't be sent, with the network an address would be. */
export function allowTrouble(typed: string): string | null {
  const allow = readAllow(typed)
  if (allow.bad !== null) return allow.fix !== null ? t("listener.allowFix", { entry: allow.bad, fix: allow.fix }) : t("listener.badAllow", { entry: allow.bad })
  return allow.tooMany ? t("listener.allowTooMany", { limit: MAX_ALLOW }) : null
}

/** The IPv4 networks a LAN slot takes, one per line. */
export function AllowField({ id, label, value, error, about, placeholder, busy, onChange }: {
  id: string; label: string; value: string; error: string | null; about: string; placeholder: string; busy: boolean; onChange: (value: string) => void
}) {
  return (
    <Labelled id={id} label={label} error={error} about={about}>
      <InputGroup>
        <InputGroupTextarea id={id} className="read-only:text-muted-foreground field-sizing-fixed h-16 min-h-0 font-mono" spellCheck={false} value={value} readOnly={busy}
          placeholder={placeholder} {...described(id, error, true)} onChange={(e) => onChange(e.target.value)} />
      </InputGroup>
    </Labelled>
  )
}

export function ConnectionActions({ busy, slow, canSave, onSave, editing = false }: {
  busy: boolean; slow: boolean; canSave: boolean; onSave: () => void; editing?: boolean
}) {
  return (
    <DraftActions closes busy={busy} slow={slow} canSave={canSave} onSave={onSave}
      discardLabel={t("commit.cancel")} saveLabel={editing ? undefined : t("commit.create")}
      className="bg-popover sticky -bottom-4 z-10 -mx-4 -mb-4 flex-wrap justify-end border-t px-4 py-3" />
  )
}
