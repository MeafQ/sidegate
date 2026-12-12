/* Remote access's paired devices on Settings, and the dialog that makes a pairing link.
 *
 * Slots: a row per device (its online dot, its name renamed in place, what it is to this page and who paired it, when it was last
 * seen, its Secrets box and its Unpair), then Pair device.
 * Variant predicate: the gateway's own page ticks a device's Secrets; a device's page only says it. Pair device takes a press while
 * remote access is on with a relay secret stored.
 * Worst-case fit: a row wraps under its name below `@row/main`; a long name truncates in its button and wraps in its field. */
import { useEffect, useRef, useState, type RefObject } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { CheckIcon, CopyIcon, LinkIcon } from "lucide-react"
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Field, FieldContent, FieldDescription, FieldLabel } from "@/components/ui/field"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group"
import { Tip } from "@/components/card"
import { BusyButton, TickBox } from "@/components/commit"
import { DeleteButton } from "@/components/delete-dialog"
import { FormDialog } from "@/components/form-dialog"
import { NAME_REFUSALS, NameEdit } from "@/components/name-edit"
import { DotMark, Quiet } from "@/components/status"
import { dismiss, say } from "@/components/toast"
import { actions, api, REMOTE_PAIR, signIn } from "@/lib/api"
import { useNow } from "@/lib/clock"
import { focusBack } from "@/lib/focus"
import { ago, listed, timeLeft } from "@/lib/format"
import { t } from "@/lib/i18n"
import { keys } from "@/lib/keys"
import { MAX_NAME_LENGTH, type PairView, type RemoteDeviceView, type RemoteView } from "@/lib/schema"
import { ending } from "@/lib/use-update"
import { isPending, useControl } from "@/lib/use-write"
import { cn } from "@/lib/utils"

/** How long Copy says Copied. */
const COPIED_MS = 1500

/** Copy, at the end of a field whose text it copies: Copied for a moment once it did; where the page may not write the clipboard,
 * as over plain http, it selects the field's text for the reader's own copy and says so. */
export function CopyButton({ text, what, field, disabled = false }: { text: string; what: string; field: RefObject<HTMLInputElement | null>; disabled?: boolean }) {
  const [said, setSaid] = useState<"copied" | "failed" | null>(null)
  useEffect(() => {
    if (said !== "copied") return
    const timer = setTimeout(() => setSaid(null), COPIED_MS)
    return () => clearTimeout(timer)
  }, [said])
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setSaid("copied")
    } catch {
      field.current?.select()
      setSaid("failed")
    }
  }
  const label = t("remote.copyLabel", { what })
  return (
    <>
      <Tip lines={[{ words: said === "failed" ? t("remote.copyFailed") : said === "copied" ? t("remote.copied") : t("remote.copy") }]}>
        <InputGroupButton size="icon-xs" aria-label={label} disabled={disabled} className="text-muted-foreground hover:text-foreground"
          onMouseDown={(e) => e.preventDefault()} onClick={() => void copy()}>
          {said === "copied" ? <CheckIcon className="text-success" /> : <CopyIcon />}
        </InputGroupButton>
      </Tip>
      <span role="status" className="sr-only">{said === "copied" ? t("remote.copied") : said === "failed" ? t("remote.copyFailed") : ""}</span>
    </>
  )
}

/** A write of a device that landed reads the devices again, so what it did shows even where the page hears no feed. */
function useRereadOnLanding(landings: number) {
  const qc = useQueryClient()
  const was = useRef(landings)
  useEffect(() => {
    if (landings === was.current) return
    was.current = landings
    void qc.invalidateQueries({ queryKey: keys.remote })
  }, [landings, qc])
}

/** Every device a device's Unpair takes with it: those it paired, down the line. */
function pairedUnder(id: string, devices: readonly RemoteDeviceView[]): RemoteDeviceView[] {
  const under: RemoteDeviceView[] = []
  const ids = [id]
  for (let i = 0; i < ids.length; i++) {
    for (const d of devices) {
      if (d.pairedBy === ids[i] && !ids.includes(d.id)) {
        ids.push(d.id)
        under.push(d)
      }
    }
  }
  return under
}

/** The question before an Unpair: not asked, asked, or answered (keeping the control's landings at the press, so a landed Unpair
 * holds the dialog busy until the row goes with the devices read again, while a refusal closes it with its toast). */
type UnpairQuestion = { readonly kind: "none" } | { readonly kind: "asked" } | { readonly kind: "answered"; readonly landings: number }

/** Unpairs a device and every device it paired, so it asks first, naming those. As a slot's Delete does. */
function Unpair({ device, devices, held }: { device: RemoteDeviceView; devices: readonly RemoteDeviceView[]; held: boolean }) {
  const remove = useControl(actions.deleteDevice(device.id), "delete")
  useRereadOnLanding(remove.landings)
  const [question, setQuestion] = useState<UnpairQuestion>({ kind: "none" })
  const trigger = useRef<HTMLButtonElement>(null)
  const landed = question.kind === "answered" && remove.landings > question.landings
  const removing = (isPending(remove.phase) && remove.way === "delete") || landed
  if (question.kind === "answered" && !removing) setQuestion({ kind: "none" })
  const under = pairedUnder(device.id, devices)
  const press = () => {
    setQuestion({ kind: "answered", landings: remove.landings })
    remove.press(undefined, { what: device.name })
  }
  return (
    <>
      <DeleteButton ref={trigger} surface="tile" name={device.name} tip={t("remote.unpair")} label={t("remote.unpairLabel", { name: device.name })}
        disabled={held} onDelete={() => setQuestion({ kind: "asked" })} />
      <AlertDialog open={question.kind !== "none"} onOpenChange={(open) => { if (!removing) setQuestion(open ? { kind: "asked" } : { kind: "none" }) }}>
        <AlertDialogContent onCloseAutoFocus={(e) => { if (trigger.current?.isConnected) { e.preventDefault(); focusBack(trigger.current) } }}>
          <AlertDialogHeader>
            <AlertDialogTitle className="[overflow-wrap:anywhere]">{t("remote.unpairTitle", { name: device.name })}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("remote.unpairDesc")}
              {under.length > 0 && <> {t("remote.unpairTakes", { names: listed(under.map((d) => d.name)) })}</>}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={removing}>{t("commit.cancel")}</AlertDialogCancel>
            <BusyButton variant="destructive" busy={removing} onClick={press}>{t("remote.unpair")}</BusyButton>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

/** A device's Secrets: a box saved at once on the gateway's own page, its words alone on a device's. */
function Secrets({ device, local }: { device: RemoteDeviceView; local: boolean }) {
  const write = useControl(actions.editDevice(device.id), "secrets")
  useRereadOnLanding(write.landings)
  const out = isPending(write.phase)
  const ticked = (out && write.way === "secrets" ? write.sent?.allowSecrets : undefined) ?? device.allowSecrets
  if (!local) return <Quiet className="whitespace-nowrap">{device.allowSecrets ? t("remote.secrets") : t("remote.noSecrets")}</Quiet>
  return (
    <label className="flex shrink-0 items-center gap-2 whitespace-nowrap">
      <TickBox ticked={ticked} waits={out ? (write.slow ? "slow" : "quick") : null} aria-label={t("remote.secretsOf", { name: device.name })}
        data-control={actions.editDevice(device.id).control}
        onToggle={() => write.press({ allowSecrets: !ticked }, { what: device.name })} />
      <span aria-hidden>{t("remote.secrets")}</span>
    </label>
  )
}

/** A device's row: its online dot, its name renamed in place, This device or who paired it, when it was seen last, Secrets and Unpair. */
function DeviceRow({ device, remote }: { device: RemoteDeviceView; remote: RemoteView }) {
  const now = useNow()
  const rename = useControl(actions.editDevice(device.id), "rename")
  useRereadOnLanding(rename.landings)
  const pending = isPending(rename.phase)
  const shown = (pending && rename.way === "rename" ? rename.sent?.name : undefined) || device.name
  const by = device.pairedBy === null ? null : remote.devices.find((d) => d.id === device.pairedBy)?.name ?? null
  const here = device.id === remote.thisDeviceId
  const facts = [
    here && t("remote.thisDevice"),
    by !== null && t("remote.pairedBy", { name: by }),
    !device.online && t("remote.seen", { ago: ago(device.seenAt, now) }),
  ].filter((f): f is string => typeof f === "string")
  return (
    <li className="flex flex-col gap-1 py-2 @row/main:flex-row @row/main:items-center @row/main:gap-3">
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <DotMark look={{ fill: { kind: "rated", rating: device.online ? "good" : "none" }, words: device.online ? t("remote.online") : t("remote.offline"), pulse: false }} />
        <NameEdit as="span" maxLength={MAX_NAME_LENGTH} shown={shown} start={device.name}
          pending={pending && rename.way === "rename"} waits={pending} refusal={rename.refusal}
          onCommit={(name, canDraw) => rename.press({ name }, { what: device.name, shows: (refusal) => NAME_REFUSALS.has(refusal.reason) && canDraw() })} />
      </span>
      <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 pl-4 @row/main:pl-0">
        {facts.length > 0 && <Quiet className="min-w-0">{facts.join(" · ")}</Quiet>}
        <span className="flex items-center gap-3">
          <Secrets device={device} local={remote.thisDeviceId === ""} />
          <Unpair device={device} devices={remote.devices} held={pending} />
        </span>
      </span>
    </li>
  )
}

const PAIR_LINK = "remote-pair-link"

/** The link a pairing made, with Copy, how long it works and the iPhone hint. */
function PairLink({ pair }: { pair: PairView }) {
  const now = useNow()
  const field = useRef<HTMLInputElement>(null)
  const expired = Date.parse(pair.expiresAt) <= now
  return (
    <Field>
      <FieldLabel htmlFor={PAIR_LINK}>{t("remote.pairLink")}</FieldLabel>
      <InputGroup>
        <InputGroupInput ref={field} id={PAIR_LINK} readOnly value={pair.pairUrl} className="font-mono" aria-describedby={`${PAIR_LINK}-help`}
          onFocus={(e) => e.currentTarget.select()} />
        <InputGroupAddon align="inline-end"><CopyButton text={pair.pairUrl} what={t("remote.pairLink")} field={field} disabled={expired} /></InputGroupAddon>
      </InputGroup>
      <FieldDescription id={`${PAIR_LINK}-help`}>
        {expired ? t("remote.pairExpired") : t("remote.pairOnce", { span: timeLeft(pair.expiresAt, now).shown })} {t("remote.pairIos")}
      </FieldDescription>
    </Field>
  )
}

/** Pair device's dialog: Allow secrets, offered where this page may give them, then Create link, then the link. Making a link is a
 * bare POST, held while it is out; its refusal or silence is its toast. */
function PairDialog({ canGiveSecrets, onClose }: { canGiveSecrets: boolean; onClose: () => void }) {
  const [allowSecrets, setAllowSecrets] = useState(false)
  const make = useMutation({
    mutationKey: ["remote-pair"], networkMode: "always",
    mutationFn: (allow: boolean) => {
      dismiss(REMOTE_PAIR)
      return api.pairDevice(allow)
    },
    onError: (error) => say(ending(REMOTE_PAIR, t("remote.pairTitle"), error), signIn),
  })
  const pair = make.data ?? null
  return (
    <FormDialog title={t("remote.pairTitle")} description={t("remote.pairDesc")} described held={make.isPending} onClose={onClose}>
      {pair === null ? (
        <>
          {canGiveSecrets && (
            <Field orientation="horizontal">
              <Checkbox id="remote-pair-secrets" checked={allowSecrets} disabled={make.isPending} onCheckedChange={(v) => setAllowSecrets(v === true)} />
              <FieldContent>
                <FieldLabel htmlFor="remote-pair-secrets" className="font-normal">{t("remote.allowSecrets")}</FieldLabel>
                <FieldDescription>{t("remote.secretsHelp")}</FieldDescription>
              </FieldContent>
            </Field>
          )}
          <div className="flex justify-end">
            <BusyButton icon={<LinkIcon />} busy={make.isPending} onClick={() => make.mutate(canGiveSecrets && allowSecrets)}>{t("remote.makeLink")}</BusyButton>
          </div>
        </>
      ) : (
        <>
          <PairLink pair={pair} />
          <div className="flex justify-end"><Button variant="outline" onClick={onClose}>{t("commit.close")}</Button></div>
        </>
      )}
    </FormDialog>
  )
}

/** The paired devices, oldest first, and Pair device. A device's page offers Allow secrets only where it has them itself. */
export function RemoteDevices({ remote, className }: { remote: RemoteView; className?: string }) {
  const [pairing, setPairing] = useState(false)
  const local = remote.thisDeviceId === ""
  const canPair = remote.enabled && remote.hasRelayAuth
  const canGiveSecrets = local || remote.devices.some((d) => d.id === remote.thisDeviceId && d.allowSecrets)
  const pairButton = (
    <Button variant="outline" size="sm" aria-disabled={!canPair || undefined} onClick={() => { if (canPair) setPairing(true) }}>
      <LinkIcon />{t("remote.pair")}
    </Button>
  )
  return (
    <section aria-labelledby="remote-devices" className={cn("flex flex-col gap-2", className)}>
      <div className="flex min-h-7 items-center justify-between gap-2">
        <h3 id="remote-devices" className="font-medium">{t("remote.devices")}</h3>
        {canPair ? pairButton : <Tip lines={[{ words: t("remote.pairOff") }]}>{pairButton}</Tip>}
      </div>
      {remote.devices.length === 0
        ? <Quiet>{t("remote.noDevices")}</Quiet>
        : <ul className="divide-border/60 flex flex-col divide-y">{remote.devices.map((d) => <DeviceRow key={d.id} device={d} remote={remote} />)}</ul>}
      {pairing && <PairDialog canGiveSecrets={canGiveSecrets} onClose={() => setPairing(false)} />}
    </section>
  )
}
