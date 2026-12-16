package daemon

import (
	"context"
	"errors"
	"fmt"
	"log"
	"maps"
	"net/http"
	"slices"
	"time"

	"sidegate/internal/domain"
	gateway "sidegate/internal/runtime"
)

// The Gateway services exit is the host slot: it takes the gateway's own traffic, by UniFi OS's and
// Network's users and unifi-core's group, and the users of the apps its scope names, through the core like a VPN Client's slot, and its row is in state's slots
// exactly while it is on. It has no UniFi VPN Client, keys or tunnel, takes none of UniFi's VPN Client
// slots, and appears in View.slots while enabled. Wherever a slot is named, in an owner, a route or an event, its ID
// is hostSlotID, which no VPN Client's slot may take.
const (
	hostSlotID   = domain.HostSlotID
	hostSlotName = "UniFi OS"
)

// gateway is the host slot's row while the exit is on.
func (c *controller) gateway() (slotRow, bool) {
	row, ok := c.state.slots[hostSlotID]
	return row, ok && row.isHost()
}

// admitHostExit refuses what the host slot can't be on. Block would cut the gateway's own services off,
// so it can't be the exit's own; a route's rule can still block what it matches.
func admitHostExit(exit domain.Exit) error {
	if exit.Block() {
		return refuse(KindValidation, RefusedGatewayBlock, "The Gateway services exit can't be Block: choose Direct, or turn it off.")
	}
	return nil
}

// PutGateway turns the Gateway services exit on, changes what it takes or its Exit for good, or turns it
// off. Expected is the host slot's version while it is on, and 0 to turn it on. Seen is what the handler
// read of unifi-core once it put the drop-in in place, which the answer and the view show.
type PutGateway struct {
	Request  domain.RequestID
	Expected domain.IntentRevision
	Enabled  bool
	Exit     *domain.Exit
	Scope    *domain.HostScope
	Seen     *hostInspection
}

// EditGateway is one owner edit of the exit's Exit at version Expected: a switch for good or for a hold,
// a trial, a keep of a timed switch or trial, or a return now. It has no name to change.
type EditGateway struct {
	Request  domain.RequestID
	Expected domain.IntentRevision
	Edit     SlotEdit
}

func (cmd PutGateway) request() domain.RequestID  { return cmd.Request }
func (cmd EditGateway) request() domain.RequestID { return cmd.Request }

func (cmd PutGateway) digest() string {
	exit, scope := "", ""
	if cmd.Exit != nil {
		wire, _ := encodeExit(*cmd.Exit)
		exit = string(wire)
	}
	if cmd.Scope != nil {
		scope = fmt.Sprintf("%+v", *cmd.Scope)
	}
	return fmt.Sprintf("gateway %d %t %s %s", cmd.Expected, cmd.Enabled, exit, scope)
}

func (cmd EditGateway) digest() string {
	exit, _ := encodeExit(cmd.Edit.exit)
	return fmt.Sprintf("editgateway %d %d %s %d", cmd.Expected, cmd.Edit.kind, exit, cmd.Edit.hold)
}

func (cmd PutGateway) answer(c *controller, s *stage) (int, any) {
	seen := c.host
	if cmd.Seen != nil {
		seen = *cmd.Seen
	}
	return c.gatewayAnswer(s, seen)
}

func (cmd EditGateway) answer(c *controller, s *stage) (int, any) { return c.gatewayAnswer(s, c.host) }

// gatewayAnswer is the exit as the stage leaves it.
func (c *controller) gatewayAnswer(s *stage, seen hostInspection) (int, any) {
	row, on := c.gateway()
	for _, staged := range s.tx.Slots {
		if staged.Slot.ID == hostSlotID {
			row, on = staged, true
		}
	}
	if slices.Contains(s.tx.DeletedSlots, hostSlotID) {
		on = false
	}
	owners := maps.Clone(c.state.owners)
	maps.Copy(owners, s.tx.Owners)
	return http.StatusOK, c.gatewayView(row, on, seen, owners, c.reportOf(hostSlotID), s.now, s.next)
}

func (cmd PutGateway) perform(c *controller, s *stage) error {
	if cmd.Seen != nil {
		// The read taken once the drop-in was in place is the view's from this revision on, so the exit
		// never shows the drop-in missing between the commit and watchHost's next read.
		seen := *cmd.Seen
		s.then(func() { c.host = seen })
	}
	row, on := c.gateway()
	switch {
	case !cmd.Enabled && !on:
		return nil
	case !cmd.Enabled && cmd.Expected != row.Slot.Version:
		return stale(uint64(row.Slot.Version))
	case !cmd.Enabled:
		c.removeGateway(s, row)
		return nil
	case !on && cmd.Expected != 0:
		return refuse(KindNotFound, RefusedGatewayOff, "The Gateway services exit is off.")
	case on && cmd.Expected != row.Slot.Version:
		return stale(uint64(row.Slot.Version))
	}
	if refusal := c.refuseUnsupported(domain.IngressGateway); refusal != nil {
		return refusal
	}
	scope := row.Scope
	if cmd.Scope != nil {
		scope = *cmd.Scope
	}
	if !on {
		if cmd.Exit == nil {
			return refuse(KindValidation, RefusedMalformed, "Turning the Gateway services exit on names its Exit.")
		}
		return c.enableGateway(s, *cmd.Exit, scope)
	}
	intent := row.Slot.Intent
	// An Exit named is the exit's for good, as PATCH's setExit always is: it ends a timed switch. A scope
	// alone keeps one.
	if cmd.Exit != nil {
		if err := admitHostExit(*cmd.Exit); err != nil {
			return err
		}
		var err error
		if intent, err = SetSlotExit(*cmd.Exit, 0).next(intent, s.now); err != nil {
			return err
		}
	}
	switch {
	case intent == row.Slot.Intent && scope == row.Scope:
		return nil
	case intent == row.Slot.Intent:
		row.Scope = scope
		row.Slot.Version++
		c.stageSlot(s, row)
		return nil
	}
	// The scope rides on the edit's row: it changes what the slot takes, not whom its routes follow.
	row.Scope = scope
	return c.edit(s, row, intent)
}

func (cmd EditGateway) perform(c *controller, s *stage) error {
	row, on := c.gateway()
	switch {
	case !on:
		return refuse(KindNotFound, RefusedGatewayOff, "The Gateway services exit is off.")
	case row.Slot.Version != cmd.Expected:
		return stale(uint64(row.Slot.Version))
	}
	if refusal := c.refuseUnsupported(domain.IngressGateway); refusal != nil {
		return refusal
	}
	switch {
	case cmd.Edit.kind == editRename:
		return refuse(KindValidation, RefusedMalformed, "The Gateway services exit has no name to change.")
	case cmd.Edit.kind == editTry && c.host.osStatus(true) != osActive:
		return refuse(KindConflict, RefusedTrialConflict, "A trial needs UniFi OS running through the Gateway services exit.")
	}
	intent, err := cmd.Edit.next(row.Slot.Intent, s.now)
	if err != nil {
		return err
	}
	if err := admitHostExit(intent.Exit()); err != nil {
		return err
	}
	if err := c.edit(s, row, intent); err != nil {
		return err
	}
	if cmd.Edit.kind == editTry {
		c.startTrial(s, intent)
	}
	return nil
}

// enableGateway makes the host slot's row on exit, taking scope. Its version goes on from the last row
// it had, so a page holding that one's is stale.
func (c *controller) enableGateway(s *stage, exit domain.Exit, scope domain.HostScope) error {
	if err := admitHostExit(exit); err != nil {
		return err
	}
	if err := admitExit(exit, c.world, c.state.sources); err != nil {
		return err
	}
	intent, err := domain.NewIntent(hostSlotName, exit, nil)
	if err != nil {
		return err
	}
	version := domain.IntentRevision(c.state.retired[retiredSlot(hostSlotID)]) + 1
	row := slotRow{Slot: domain.Slot{ID: hostSlotID, Version: version, Intent: intent, Allocation: domain.HostAllocation()}, CreatedAt: s.now, Scope: scope}
	c.rehome(s, slotRow{}, row, false)
	c.stageSlot(s, row)
	return nil
}

// removeGateway takes the host slot's row away at once: it has no VPN Client for UniFi to retire, and
// the plan without it closes its gate. Its routes end now, with the moves they owed, and owners nothing
// else follows go with it.
func (c *controller) removeGateway(s *stage, row slotRow) {
	c.rehome(s, row, row.deleted(c.world.routes), true)
	c.endRoutes(s, row.keys(c.world.routes))
	s.tx.DeletedSlots = append(s.tx.DeletedSlots, hostSlotID)
	if s.tx.Retired == nil {
		s.tx.Retired = map[string]uint64{}
	}
	s.tx.Retired[retiredSlot(hostSlotID)] = uint64(row.Slot.Version)
	rows := maps.Clone(c.state.slots)
	delete(rows, hostSlotID)
	if uses, reverts := usesOf(rows, c.world.routes), revertsOf(rows); !slices.Equal(uses, s.next.uses) || !slices.Equal(reverts, s.next.reverts) {
		s.next = s.next.with(worldChange{uses: uses, reverts: reverts})
	}
	s.then(func() {
		delete(c.state.slots, hostSlotID)
		c.state.retired[retiredSlot(hostSlotID)] = uint64(row.Slot.Version)
	})
}

// reportOf is the runtime's last report of a slot.
func (c *controller) reportOf(id domain.SlotID) gateway.SlotReport {
	for _, r := range c.last.Slots {
		if r.Slot == id {
			return r
		}
	}
	return gateway.SlotReport{}
}

// planHost is the host slot's selection as the plan carries it. A route policy finds down fails open:
// the gateway's own traffic goes out the WAN, not nowhere. Policy still reports it down, and a Block the
// owner chose for a rule stays a drop.
func planHost(row slotRow, selection domain.Selection) domain.Selection {
	if _, down := selection.Down(); down && row.isHost() {
		return domain.Direct()
	}
	return selection
}

// HostScopeDTO is schema.ts's GatewayScope: the optional apps the Gateway services exit takes besides
// UniFi OS and Network, or the ones this gateway has installed.
type HostScopeDTO struct {
	Protect bool `json:"protect"`
	Drive   bool `json:"drive"`
	Access  bool `json:"access"`
	Talk    bool `json:"talk"`
	Connect bool `json:"connect"`
}

func (s HostScopeDTO) scope() domain.HostScope { return domain.HostScope(s) }

// GatewayView is schema.ts's GatewayView: the Gateway services exit, beside the VPN Client slots. Scope
// is the apps it takes while on, and none while off. Available is the apps this gateway has installed,
// and osStatus how unifi-core stands with the exit. While on it carries the host slot as a SlotView does
// a VPN Client's, but for the name, UniFi and the tunnel, which it has none of.
type GatewayView struct {
	Enabled   bool         `json:"enabled"`
	Scope     HostScopeDTO `json:"scope"`
	Available HostScopeDTO `json:"available"`
	OSStatus  string       `json:"osStatus"`
	*GatewaySlotView
}

// GatewaySlotView is the host slot's part of GatewayView, field for field a SlotView's.
type GatewaySlotView struct {
	CreatedAt     time.Time             `json:"createdAt"`
	ID            domain.SlotID         `json:"id"`
	Version       domain.IntentRevision `json:"version"`
	Exit          ExitDTO               `json:"exit"`
	Revert        *RevertDTO            `json:"revert"`
	Status        string                `json:"status"`
	DownReason    *string               `json:"downReason"`
	Server        *domain.LineageID     `json:"server"`
	AppliedServer *domain.LineageID     `json:"appliedServer"`
	LeavingBy     *time.Time            `json:"leavingBy"`
	Pending       bool                  `json:"pending"`
	Runtime       GatewayReportDTO      `json:"runtime"`
	Backups       []domain.LineageID    `json:"backups"`
	Rules         []SlotRuleView        `json:"rules"`
}

// GatewayReportDTO is schema.ts's GatewayReport: a SlotReport with no network.
type GatewayReportDTO struct {
	Phase     string       `json:"phase"`
	Applied   SelectionDTO `json:"applied"`
	ErrorCode *string      `json:"errorCode"`
}

func (c *controller) gatewayView(row slotRow, on bool, seen hostInspection, owners map[domain.Owner]policyMemory, report gateway.SlotReport, now time.Time, w world) GatewayView {
	view := GatewayView{Enabled: on, Available: HostScopeDTO(seen.available), OSStatus: seen.osStatus(on)}
	if !on {
		return view
	}
	view.Scope = HostScopeDTO(row.Scope)
	s := c.slotView(row, owners, report, now, w)
	view.GatewaySlotView = &GatewaySlotView{
		CreatedAt: s.CreatedAt, ID: s.ID, Version: s.Version, Exit: s.Exit, Revert: s.Revert, Status: s.Status, DownReason: s.DownReason,
		Server: s.Server, AppliedServer: s.AppliedServer, LeavingBy: s.LeavingBy, Pending: s.Pending,
		Runtime: GatewayReportDTO{Phase: s.Runtime.Phase, Applied: s.Runtime.Applied, ErrorCode: s.Runtime.ErrorCode},
		Backups: s.Backups, Rules: s.Rules,
	}
	return view
}

// sawHost takes a read of the apps and unifi-core, and publishes one that changes the view.
func (c *controller) sawHost(seen hostInspection) {
	if seen == c.host {
		return
	}
	c.host = seen
	c.publish(c.now())
}

// GatewayInputDTO is schema.ts's GatewayInput. Turning the exit on names its Exit, and its scope or none;
// while on, either left out keeps what it is, and turning it off needs neither.
type GatewayInputDTO struct {
	Enabled *bool         `json:"enabled"`
	Exit    *ExitDTO      `json:"exit,omitempty"`
	Scope   *HostScopeDTO `json:"scope,omitempty"`
}

// parsePutGateway reads a GatewayInput under If-None-Match: * to turn the exit on, or If-Match with the
// host slot's version while it is on.
func parsePutGateway(r *http.Request, body []byte) (PutGateway, *Answer) {
	expected, refused := precondition(r)
	if refused != nil {
		return PutGateway{}, refused
	}
	var dto GatewayInputDTO
	if refused := decode(body, &dto); refused != nil {
		return PutGateway{}, refused
	}
	if dto.Enabled == nil {
		return PutGateway{}, webRefusal(http.StatusBadRequest, "validation", RefusedMalformed, "enabled is true or false.")
	}
	cmd := PutGateway{Expected: replaceable(r, expected), Enabled: *dto.Enabled}
	if dto.Exit != nil {
		exit, err := dto.Exit.admit()
		if err != nil {
			return PutGateway{}, admission(err)
		}
		if err := admitHostExit(exit); err != nil {
			return PutGateway{}, admission(err)
		}
		cmd.Exit = &exit
	}
	if dto.Scope != nil {
		scope := dto.Scope.scope()
		cmd.Scope = &scope
	}
	return cmd, nil
}

// parseEditGateway reads one SlotEdit of the exit under If-Match: a setExit, a tryExit, a keep or a revertNow.
func parseEditGateway(r *http.Request, body []byte) (Command, *Answer) {
	expected, refused := precondition(r)
	if refused != nil {
		return nil, refused
	}
	dto, refused := decodeSlotEdit(body)
	if refused != nil {
		return nil, refused
	}
	if dto.Kind == "rename" {
		return nil, invalid(RefusedMalformed, "The Gateway services exit has no name to change.")
	}
	edit, refused := dto.admitGateway()
	if refused != nil {
		return nil, refused
	}
	if edit.kind == editSetExit || edit.kind == editTry {
		if err := admitHostExit(edit.exit); err != nil {
			return nil, admission(err)
		}
	}
	return EditGateway{Expected: replaceable(r, expected), Edit: edit}, nil
}

// hostWriteLimit bounds each step of a gateway write that runs systemctl: putting the drop-in in place and
// reading it, and settling it once the controller has answered.
const hostWriteLimit = 15 * time.Second

// putGateway decides a GatewayInput outside the controller, since the drop-in it may need runs
// systemctl. A write that leaves the exit on, on a gateway with unifi-core.service, puts the drop-in in
// place first, and refuses on one with no unifi-core group; one already on puts it back, so the page's
// Re-apply is that write again. A write that leaves the exit on waits for a systemd it can read, so it
// never commits without the drop-in; turning it off doesn't, and keeps the view's last read. Once the controller has answered, whatever it decided, the drop-in goes if
// the exit as it then stands is off, so a refused write leaves none behind. None of it
// stops for a client that leaves: the write holds the drop-in's lock from its install to that settle, and
// runs each step on its own deadline.
func (w *web) putGateway() http.Handler {
	return w.outside("gateway", maxBody, func(rw http.ResponseWriter, r *http.Request, body []byte) pageDecision {
		cmd, refused := parsePutGateway(r, body)
		if refused != nil {
			return refused
		}
		a := w.app
		if cmd.Enabled {
			if refusal := a.control.refuseUnsupported(domain.IngressGateway); refusal != nil {
				return refusal.answer()
			}
		}
		a.hostWrite.Lock()
		ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), hostWriteLimit)
		defer cancel()
		units, err := a.dropIn.units(ctx)
		if err != nil && cmd.Enabled {
			a.hostWrite.Unlock()
			log.Printf("gateway: %v", err)
			writeAnswer(rw, webRefusal(http.StatusServiceUnavailable, "retryable", RefusedUnavailable, "The gateway couldn't read its services. Try again."))
			return nil
		}
		if cmd.Enabled && units.core {
			switch err := a.dropIn.install(ctx); {
			case errors.Is(err, gateway.ErrHostOSGroup):
				a.hostWrite.Unlock()
				return (&CommandError{Kind: KindConflict, Reason: RefusedOSUnavailable,
					Message: "This gateway has no unifi-core group, so the Gateway services exit can't take UniFi OS."}).answer()
			case err != nil:
				a.hostWrite.Unlock()
				log.Printf("gateway: unifi-core's drop-in: %v", err)
				writeAnswer(rw, webRefusal(http.StatusServiceUnavailable, "retryable", RefusedUnavailable, "The gateway couldn't put unifi-core's drop-in in place. Try again."))
				return nil
			}
		}
		if err == nil {
			seen := a.dropIn.inspectUnits(ctx, cmd.Enabled, units)
			cmd.Seen = &seen
		}
		return held{pageDecision: runs{cmd}, release: func() {
			defer a.hostWrite.Unlock()
			a.settleDropIn(context.WithoutCancel(r.Context()))
		}}
	})
}

// settleDropIn takes the drop-in away unless the exit as published is on, then asks for a read. The view a write's answer is published with already holds its revision, so this settles on what
// the controller committed. Its caller holds hostWrite.
func (a *App) settleDropIn(ctx context.Context) {
	ctx, cancel := context.WithTimeout(ctx, hostWriteLimit)
	defer cancel()
	if !a.Snapshot().gatewayEnabled() {
		if err := a.dropIn.remove(ctx); err != nil {
			log.Printf("gateway: removing unifi-core's drop-in: %v", err)
		}
	}
	a.nudgeHost()
}

// restartOS restarts unifi-core onto the drop-in's group, at the owner's press, while the exit takes it
// and the drop-in is in place and loaded: a restart on a drop-in systemd hasn't loaded changes nothing.
// It answers before unifi-core goes down.
func (w *web) restartOS(r *http.Request, _ []byte) (any, *Answer) {
	a := w.app
	switch v := a.Snapshot(); {
	case !v.gatewayEnabled() || v.Host.OSStatus == osInactive:
		return nil, webRefusal(http.StatusConflict, string(KindConflict), RefusedOSTierOff, "The Gateway services exit doesn't take UniFi OS.")
	case !a.dropIn.inForce(r.Context()):
		return nil, webRefusal(http.StatusConflict, string(KindConflict), RefusedDropInMissing, "unifi-core's drop-in isn't in place and loaded. Re-apply Gateway services to put it back.")
	}
	if err := a.dropIn.restartOS(r.Context()); err != nil {
		log.Printf("gateway: restarting unifi-core: %v", err)
		return nil, unavailable()
	}
	a.nudgeHost()
	return struct{}{}, nil
}
