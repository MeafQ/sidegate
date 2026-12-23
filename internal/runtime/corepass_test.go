package runtime

import (
	"bytes"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
)

// The fake API can misroute one user despite correct tags, overrides and
// default decisions. Either socket must be sufficient to reject readback.
func TestSmartDNSReadback(t *testing.T) {
	p := smartPlan(t)
	p.Slots[0].DefaultUser = true
	p.Slots[0].Selection = domain.Serving(testRef("srvA"))
	p.Slots[0].Rules = append(p.Slots[0].Rules, coreRule{ID: "mirror", Digest: digestOf("06"), Selection: domain.Direct()})
	s := p.Slots[0]
	p.Recording = &RecordingSpec{Scope: s.ID}
	for _, fault := range []string{"none", "missing user", "wrong UUID", "extra user", "wrong route", "anonymous TCP", "anonymous UDP", "default UDP", "mirror TCP", "direct default", "sniffing", "stale digest"} {
		t.Run(fault, func(t *testing.T) {
			m := p.mode(s)
			m.sniffs = fault == "sniffing"
			own := p.rules()
			if fault == "direct default" {
				own[len(own)-1].Outbound = directTag
			}
			if fault == "stale digest" {
				own[0].RuleTag += "1"
			}
			first, second := outboundTag(testRef("srvA")), outboundTag(testRef("srvB"))
			obs := coreObservation{inbounds: listeners(s.ID, m), rules: own, outbounds: []string{blockTag, directTag, first, second},
				Applied: map[domain.SlotID]slotShown{}, Serving: map[domain.RouteKey][]string{}, checks: map[domain.SlotID]check{}, order: map[domain.SlotID]ruleOrder{}}
			x := &xray{api: fakeCore(t, func(method string, req []byte) ([]byte, string) {
				switch method {
				case handlerService + "GetInboundUsers":
					users := s.users()
					if bytes.Contains(req, []byte(".udp")) {
						switch fault {
						case "missing user":
							users = users[1:]
						case "wrong UUID":
							users[0].id = users[1].id
						case "extra user":
							users = append(users, listenerAccount(s.ID))
						}
					}
					var resp []byte
					for _, user := range users {
						account := typedMessage("xray.proxy.vless.Account", pbString(nil, 1, user.id))
						resp = pbBytes(resp, 1, pbBytes(pbString(nil, 2, user.email), 3, account))
					}
					return resp, "0"
				case routingService + "TestRoute":
					tag := blockTag
					if bytes.Contains(req, []byte(smartDNSEmail(s.ID, "video"))) {
						tag = first
						if fault == "wrong route" && bytes.Contains(req, []byte(".tcp")) {
							tag = second
						}
					} else if bytes.Contains(req, []byte(smartDNSEmail(s.ID, "games"))) {
						tag = second
					} else if bytes.Contains(req, []byte(smartDNSEmail(s.ID, "mirror"))) {
						if fault != "mirror TCP" || !bytes.Contains(req, []byte(".tcp")) {
							tag = directTag
						}
					} else if bytes.Contains(req, []byte(smartDNSEmail(s.ID, ""))) {
						if fault != "default UDP" || !bytes.Contains(req, []byte(".udp")) {
							tag = first
						}
					} else if fault == "anonymous TCP" && bytes.Contains(req, []byte(".tcp")) ||
						fault == "anonymous UDP" && bytes.Contains(req, []byte(".udp")) {
						tag = first
					}
					return pbString(nil, 12, tag), "0"
				case routingService + "GetBalancerInfo":
					tag := first
					if bytes.Contains(req, []byte("b.bridge.games")) {
						tag = second
					} else if bytes.Contains(req, []byte("b.bridge.mirror")) {
						tag = directTag
					} else if !bytes.Contains(req, []byte("b.bridge.video")) && !bytes.HasSuffix(req, []byte("b.bridge")) {
						t.Errorf("unexpected balancer %q", req)
					}
					return pbBytes(nil, 1, pbBytes(nil, 5, pbString(nil, 2, tag))), "0"
				}
				return nil, "12"
			})}
			c := passOn(x)
			if err := c.slot(t.Context(), p, s, &obs, setOf(obs.outbounds), others{}); err != nil {
				t.Fatal(err)
			}
			if live := obs.Serving[domain.RouteKey{Slot: s.ID}]; fault == "none" && !slices.Equal(live, []string{first}) {
				t.Fatalf("anonymous probe replaced default readback: %v", live)
			}
			if _, applied := obs.Applied[s.ID]; applied != (fault == "none") {
				t.Fatalf("applied %v, check %v", applied, obs.checks[s.ID])
			}
		})
	}
}

// Exercise the pinned binary's config loader, AlterInbound, ListRule, and
// TestRoute, including a revision with no remaining Proxy rules.
func TestSmartDNSHotUsersLive(t *testing.T) {
	bin := xrayBin(t)
	p := smartPlan(t)
	dir := shortDir(t)
	startXray(t, decode(t, must(render(p, dir))))
	w, _ := fakeTools(t, activeCore, time.Hour)
	x := w.core
	x.api, x.binary, x.sockets, x.geoDir = newCoreAPI(filepath.Join(dir, apiSocket)), bin, dir, ""
	defer x.api.closeIdle()
	defer x.reads.Wait()
	c := passOn(x)
	ctx := t.Context()
	for i, rules := range [][]coreRule{p.Slots[0].Rules, p.Slots[0].Rules[:1], nil, p.Slots[0].Rules} {
		p.Slots[0].Rules = rules
		p.Recording = nil
		if i == 1 {
			p.Recording = &RecordingSpec{Socket: filepath.Join(dir, "record.sock"), Scope: "bridge", Generation: "1"}
		}
		before, err := c.observe(ctx, p)
		if err != nil {
			t.Fatal(err)
		}
		steps, err := c.hotApply(ctx, p, before, i != 0)
		if err != nil {
			t.Fatalf("revision %d, %v: %v", i, steps, err)
		}
		for _, step := range steps {
			if strings.Contains(step, " inbound ") || strings.Contains(step, "override b.bridge ->") || strings.Contains(step, directTag) {
				t.Fatalf("unexpected update %s", step)
			}
		}
		after, err := c.observe(ctx, p)
		if err != nil || after.checks["bridge"] != checkPassed || !slices.Equal(after.rules, p.rules()) {
			t.Fatalf("revision %d: %v, read %v, checks %+v, users %+v, rules %+v, serving %+v", i, steps, err, after.checks, after.listenerUsers, after.rules, after.Serving)
		}
		if again, err := c.hotApply(ctx, p, after, false); err != nil || len(again) != 0 {
			t.Fatalf("second apply changed the core: %v, %v", again, err)
		}
	}
}

func TestSmartDNSHotUserChanges(t *testing.T) {
	before, after := smartPlan(t), smartPlan(t)
	after.Slots[0].Rules[0].ID = "native"
	s := before.Slots[0]
	tags := listeners(s.ID, s.mode())
	obs := coreObservation{
		inbounds: append(slices.Clone(tags), probeTag), rules: before.rules(),
		outbounds:     []string{blockTag, directTag, outboundTag(testRef("srvA")), outboundTag(testRef("srvB"))},
		listenerUsers: map[string][]inboundUser{tags[0]: s.users(), tags[1]: s.users()},
	}
	core := newProbeRuleCore(t)
	steps, err := passOn(core.x).hotApply(t.Context(), after, obs, true)
	if err != nil {
		t.Fatal(err)
	}
	rewrite := slices.Index(steps, routingStep)
	for _, tag := range tags {
		add := slices.Index(steps, "core add "+tag+" user "+smartDNSEmail(s.ID, "native"))
		remove := slices.Index(steps, "core remove "+tag+" user "+smartDNSEmail(s.ID, "video"))
		if add < 0 || add >= rewrite || remove <= rewrite {
			t.Fatalf("expected user add, routing replacement, then removal on %s: %v", tag, steps)
		}
	}
	if !slices.Contains(steps, "core remove outbound "+directTag) || core.called(handlerService+"RemoveInbound") {
		t.Fatalf("failed to retire Direct or replaced a socket: %v", steps)
	}
	cmds := core.commands(t)
	if len(cmds) != 1 || !strings.HasPrefix(cmds[0], "api adrules ") || !strings.Contains(cmds[0], string(marshal(renderRouting(after)))) {
		t.Fatalf("unexpected routing commands: %v", cmds)
	}
}
