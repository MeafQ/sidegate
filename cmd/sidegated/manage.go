package main

import (
	"bufio"
	"cmp"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"reflect"
	"slices"
	"strings"
	"unicode"

	"sidegate/internal/daemon"
	"sidegate/internal/domain"
)

// A line at a time works in UniFi's Debug console and over SSH, including
// terminals with no cursor keys, alternate screen, or colour support.
type console struct {
	client *local
	in     *bufio.Scanner
	out    io.Writer
}

func manage(ctx context.Context, dir string, in io.Reader, out io.Writer) error {
	l, err := dialLocal(dir)
	if err != nil {
		return err
	}
	c := console{l, bufio.NewScanner(in), out}
	err = c.run(ctx)
	if errors.Is(err, io.EOF) {
		return nil
	}
	return err
}

func (c *console) ask(prompt string) (string, error) {
	if _, err := fmt.Fprint(c.out, prompt); err != nil {
		return "", err
	}
	if !c.in.Scan() {
		return "", cmp.Or(c.in.Err(), io.EOF)
	}
	return strings.TrimSpace(c.in.Text()), nil
}

// Treat every display name (including provider-supplied names) as text.
// No terminal controls, bidi overrides or multiline prompts.
func plain(s string) string {
	s = strings.Map(func(r rune) rune {
		if !unicode.IsPrint(r) {
			return ' '
		}
		return r
	}, s)
	return strings.Join(strings.Fields(s), " ")
}

type managementView struct {
	daemon.View
	servers []daemon.ServerView
	names   map[domain.LineageID]string
}

func (l *local) managementView(ctx context.Context, where choice) (managementView, error) {
	var v managementView
	if err := l.do(ctx, "GET", "api/state", nil, nil, &v.View); err != nil {
		return v, err
	}
	if where.open == "sources" {
		return v, nil
	}
	if where.open == "" && !slices.ContainsFunc(v.Slots, func(s daemon.SlotView) bool { return s.Exit.Kind == "server" }) {
		return v, nil
	}
	sources := make(map[domain.SourceID]string)
	for _, s := range v.Sources {
		sources[s.ID] = plain(s.Name)
	}
	v.names = make(map[domain.LineageID]string)
	for cursor := ""; ; {
		var page daemon.ServerPage
		if err := l.do(ctx, "GET", "api/servers?limit=200&cursor="+url.QueryEscape(cursor), nil, nil, &page); err != nil {
			return v, err
		}
		v.servers = append(v.servers, page.Items...)
		for _, s := range page.Items {
			name := cmp.Or(plain(s.Label), "Server")
			if source := sources[s.Source]; source != "" {
				name += " · " + source
			}
			v.names[s.ID] = name
		}
		if page.Next == "" {
			return v, nil
		}
		cursor = string(page.Next)
	}
}

func (v *managementView) exit(e daemon.ExitDTO) string {
	switch e.Kind {
	case "direct":
		return "Direct (WAN)"
	case "block":
		return "Block"
	case "all":
		return "All servers"
	case "group":
		for _, g := range v.Groups {
			if g.ID == e.Group {
				return "Group " + plain(g.Name)
			}
		}
	case "route":
		for _, r := range v.Routes {
			if r.ID == e.Route {
				return "Route " + plain(r.Name)
			}
		}
	case "source":
		for _, s := range v.Sources {
			if s.ID == e.Source {
				return "Source " + plain(s.Name)
			}
		}
	case "server":
		return cmp.Or(v.names[e.Server], "Unavailable server")
	}
	return "Unavailable"
}

func slotState(s daemon.SlotView) string {
	if s.Unifi != nil && s.Unifi.Known && s.Unifi.Client != "present" {
		return "VPN Client " + plain(s.Unifi.Client)
	}
	switch {
	case s.Pending:
		return "Pending"
	case s.Status == "failed":
		return "Offline"
	case s.Runtime.Phase != "" && s.Runtime.Phase != "ready":
		return plain(s.Runtime.Phase)
	}
	for _, r := range s.Rules {
		if r.Status == "failed" {
			return "Rule offline"
		}
	}
	return plain(s.Status)
}

func slotLabel(s daemon.SlotView) string {
	switch s.Ingress.Kind {
	case "gateway":
		return "UniFi OS"
	case "smartDns":
		return plain(s.Name) + " · Network routing"
	case "forward":
		return plain(s.Name) + " · Port forward"
	case "proxy":
		return plain(s.Name) + " · Proxy"
	default:
		return plain(s.Name) + " · VPN Client"
	}
}

// A number selects a row of the current menu. Its path, ID and body come
// from the daemon snapshot.
type choice struct {
	label   string
	detail  string
	open    string
	slot    domain.SlotID
	version domain.IntentRevision
	edit    daemon.SlotEditDTO
	refresh domain.SourceID
	probe   domain.LineageID
	// The revision of the named target is independent of the slot's.
	targetRevision uint64
}

type screen struct {
	title string
	rows  []choice
}

func (v *managementView) home() screen {
	m := screen{title: "Connections"}
	for _, s := range v.Slots {
		row := choice{label: slotLabel(s), detail: slotState(s) + " · " + v.exit(s.Exit), open: "connection", slot: s.ID}
		if s.Revert != nil {
			row.detail += " · timed"
		}
		if s.Ingress.Kind == "gateway" {
			m.rows = slices.Insert(m.rows, 0, row)
		} else {
			m.rows = append(m.rows, row)
		}
	}
	m.rows = append(m.rows, choice{label: "Test a server", open: "test"}, choice{label: "Subscriptions", open: "sources"})
	return m
}

func (v *managementView) subscriptions() screen {
	m := screen{title: "Refresh a subscription"}
	for _, s := range v.Sources {
		if s.Origin.Kind != "remote" || s.Origin.RemoteOriginDTO == nil {
			continue
		}
		state := fmt.Sprintf("%d stored, %d missing", s.Stored, s.Missing)
		if f := s.Origin.Fetch.FailureCode; f != nil {
			state += " · " + plain(string(*f))
		}
		m.rows = append(m.rows, choice{label: "Refresh " + plain(s.Name), detail: state, refresh: s.ID, targetRevision: uint64(s.Revision)})
	}
	return m
}

func (v *managementView) connection(s daemon.SlotView, servers bool) screen {
	gateway := s.Ingress.Kind == "gateway"
	m := screen{title: slotLabel(s) + " · " + slotState(s) + "\nExit: " + v.exit(s.Exit)}
	if s.AppliedServer != nil && *s.AppliedServer != s.Exit.Server {
		prefix := "Applied: "
		if s.Exit.Kind == "route" {
			prefix = "Default: "
		}
		m.title += "\n" + prefix + v.exit(daemon.ExitDTO{Kind: "server", Server: *s.AppliedServer})
	}
	action := func(label, kind string) choice {
		return choice{label: label, slot: s.ID, version: s.Version, edit: daemon.SlotEditDTO{Kind: kind}}
	}
	if r := s.Revert; r != nil {
		m.title += "\nReturns at " + r.At.UTC().Format("02 Jan 15:04:05 UTC") + " to " + v.exit(r.Exit)
		if r.Trial {
			m.title += " (trial)"
		}
		m.rows = []choice{action("Keep "+v.exit(s.Exit), "keep"), action("Revert to "+v.exit(r.Exit), "revertNow")}
		return m
	}
	if gateway && v.Host.OSStatus != "active" {
		m.title += "\nUniFi OS must be active for a trial."
		return m
	}
	if gateway && (s.Status == "failed" || slices.ContainsFunc(s.Rules, func(r daemon.SlotRuleView) bool { return r.Status == "failed" })) {
		m.title += "\nWarning: the trial returns to an exit reporting a failure."
	}
	add := func(e daemon.ExitDTO, rev uint64) {
		if e == s.Exit {
			return
		}
		row := action(v.exit(e), "setExit")
		row.edit.Exit = &e
		row.targetRevision = rev
		if gateway {
			row.edit.Kind = "tryExit"
			row.detail = "Try for 5 min"
		} else {
			row.edit.Duration = &daemon.HoldDTO{Seconds: 3600}
			row.detail = "Switch for 1 h"
		}
		m.rows = append(m.rows, row)
	}
	if s.Ingress.Kind == "smartDns" {
		for _, r := range v.Routes {
			if slices.ContainsFunc(r.Rules, func(rule daemon.RouteRuleView) bool {
				return domain.SmartDNSCompatible(r.Default.Kind == "direct", rule.Domains > 0, rule.IPs > 0)
			}) {
				add(daemon.ExitDTO{Kind: "route", Route: r.ID}, uint64(r.Revision))
			}
		}
		return m
	}
	if servers {
		for _, srv := range v.servers {
			if srv.Presence == "present" && srv.Supported {
				add(daemon.ExitDTO{Kind: "server", Server: srv.ID}, 0)
			}
		}
		return m
	}
	for _, g := range v.Groups {
		if len(g.Resolved) > 0 {
			add(daemon.ExitDTO{Kind: "group", Group: g.ID}, uint64(g.Revision))
		}
	}
	for _, src := range v.Sources {
		if len(src.Resolved) > 0 {
			add(daemon.ExitDTO{Kind: "source", Source: src.ID}, uint64(src.Revision))
		}
	}
	for _, r := range v.Routes {
		add(daemon.ExitDTO{Kind: "route", Route: r.ID}, uint64(r.Revision))
	}
	if len(v.BuiltIns) > 0 && len(v.BuiltIns[0].Resolved) > 0 {
		add(daemon.ExitDTO{Kind: "all"}, 0)
	}
	add(daemon.ExitDTO{Kind: "direct"}, 0)
	m.rows = append(m.rows, choice{label: "Single server", slot: s.ID, open: "servers"})
	return m
}

func (v *managementView) menu(where choice) (screen, bool) {
	switch where.open {
	case "":
		return v.home(), true
	case "sources":
		return v.subscriptions(), true
	case "test":
		m := screen{title: "Test a server"}
		for _, s := range v.servers {
			if s.Presence == "present" && s.Supported {
				m.rows = append(m.rows, choice{label: "Test " + v.names[s.ID], detail: "Last check: " + plain(s.Health.Verdict), probe: s.ID})
			}
		}
		return m, true
	default:
		for _, s := range v.Slots {
			if s.ID == where.slot {
				return v.connection(s, where.open == "servers"), true
			}
		}
		return screen{}, false
	}
}

func (c *console) run(ctx context.Context) error {
	var where choice
	for {
		v, err := c.client.managementView(ctx, where)
		if err != nil {
			return err
		}
		menu, ok := v.menu(where)
		if !ok {
			fmt.Fprintln(c.out, "Connection removed.")
			where = choice{}
			continue
		}
		header := fmt.Sprintf("%s · WAN %s", cmp.Or(plain(v.Host.Hostname), "Sidegate"), plain(v.WAN))
		pick, err := c.selectRow(header, menu)
		if err != nil {
			return err
		}
		if pick.open == "reload" {
			continue
		}
		if pick.open == "back" {
			if where.open == "servers" {
				where.open = "connection"
			} else {
				where = choice{}
			}
			continue
		}
		if pick.open != "" {
			where = pick
			continue
		}
		if err := c.review(ctx, where, pick, header, menu.title); err != nil {
			return err
		}
		if where.open == "servers" {
			where.open = "connection"
		}
	}
}

const menuSize = 8

func (c *console) selectRow(header string, m screen) (choice, error) {
	for start := 0; ; {
		rows := m.rows[start:min(start+menuSize, len(m.rows))]
		fmt.Fprintf(c.out, "\n%s\n%s\n", header, m.title)
		if len(rows) == 0 {
			fmt.Fprintln(c.out, "No choices available.")
		}
		for i, row := range rows {
			fmt.Fprintf(c.out, "%d  %s\n", i+1, row.label)
			if row.detail != "" {
				fmt.Fprintln(c.out, "   "+row.detail)
			}
		}
		if len(m.rows) > menuSize {
			fmt.Fprintf(c.out, "%d–%d of %d · p prev / n next\n", start+1, start+len(rows), len(m.rows))
		}
		answer, err := c.ask("r reload · 0 back · q quit\n> ")
		if err != nil {
			return choice{}, err
		}
		switch answer {
		case "q":
			return choice{}, io.EOF
		case "0":
			return choice{open: "back"}, nil
		case "r":
			return choice{open: "reload"}, nil
		case "n":
			if start+len(rows) < len(m.rows) {
				start += len(rows)
			}
			continue
		case "p":
			start = max(0, start-menuSize)
			continue
		}
		if len(answer) == 1 && answer[0] >= '1' && int(answer[0]-'0') <= len(rows) {
			return rows[int(answer[0]-'1')], nil
		}
		fmt.Fprintln(c.out, "Choose a listed number.")
	}
}

func randomHex(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return hex.EncodeToString(b)
}

func (c *console) review(ctx context.Context, where, pick choice, site, title string) error {
	fmt.Fprintf(c.out, "\n%s\n%s\n%s\n", site, title, pick.label)
	switch {
	case pick.probe != "":
		fmt.Fprintln(c.out, "This test updates server health and can affect routing.")
	case pick.refresh != "":
		fmt.Fprintln(c.out, "The new server list can affect active connections.")
	case pick.edit.Kind == "tryExit" || pick.edit.Kind == "setExit":
		fmt.Fprintf(c.out, "%s. Traffic can be interrupted.\nReturns automatically unless kept.\n", pick.detail)
	case pick.edit.Kind == "keep":
		fmt.Fprintln(c.out, "This makes the current exit permanent. Check access first.")
	case pick.edit.Kind == "revertNow":
		fmt.Fprintln(c.out, "This ends the timed switch immediately.")
	}
	ok, err := c.ask("Type yes to confirm, Enter to cancel: ")
	if err != nil {
		return err
	}
	if ok == "q" {
		return io.EOF
	}
	if ok != "yes" {
		fmt.Fprintln(c.out, "Cancelled.")
		return nil
	}
	fresh, err := c.client.managementView(ctx, where)
	if err != nil {
		return err
	}
	menu, exists := fresh.menu(where)
	if !exists || !slices.ContainsFunc(menu.rows, func(row choice) bool {
		return row.label == pick.label && row.slot == pick.slot && row.version == pick.version && row.targetRevision == pick.targetRevision &&
			row.refresh == pick.refresh && row.probe == pick.probe && reflect.DeepEqual(row.edit, pick.edit)
	}) {
		fmt.Fprintln(c.out, "Selection changed. Review the latest menu.")
		return nil
	}
	return c.apply(ctx, pick)
}

func (c *console) apply(ctx context.Context, pick choice) error {
	var session daemon.Session
	if err := c.client.do(ctx, "GET", "api/session", nil, nil, &session); err != nil {
		return err
	}
	h := make(http.Header)
	h.Set(daemon.CSRFHeader, session.CSRF)
	h.Set("Idempotency-Key", randomHex(16))
	var body []byte
	method := "POST"
	var path string
	var probe daemon.ProbeResult
	var result any = &struct{}{}
	switch {
	case pick.probe != "":
		path = "api/servers/" + url.PathEscape(string(pick.probe)) + "/probe"
		result = &probe
	case pick.refresh != "":
		path = "api/sources/" + url.PathEscape(string(pick.refresh)) + "/refresh"
	default:
		path = "api/slots/" + url.PathEscape(string(pick.slot))
		method = "PUT"
		if pick.slot == "gateway" {
			method = "PATCH"
		}
		h.Set("If-Match", fmt.Sprintf(`"%d"`, pick.version))
		h.Set("Content-Type", "application/json")
		var err error
		body, err = json.Marshal(pick.edit)
		if err != nil {
			return err
		}
	}
	for {
		err := c.client.do(ctx, method, path, h, body, result)
		if err == nil {
			break
		}
		if refusal, ok := errors.AsType[*localRefusal](err); ok && refusal.status < 500 {
			fmt.Fprintln(c.out, plain(refusal.Error()))
			return nil
		}
		fmt.Fprintln(c.out, "No reliable answer. The change may have landed.")
		line, err := c.ask("Type retry to repeat the same request, Enter to reload: ")
		if err != nil {
			return err
		}
		if line != "retry" {
			return nil
		}
	}
	switch {
	case pick.probe != "":
		fmt.Fprintf(c.out, "Test: %s", plain(probe.Verdict))
		if probe.PingMs != nil {
			fmt.Fprintf(c.out, " · %.0f ms", *probe.PingMs)
		}
		fmt.Fprintln(c.out)
	case pick.refresh != "":
		fmt.Fprintln(c.out, "Refresh queued. Reload to check the result.")
	default:
		fmt.Fprintln(c.out, "Saved. Reload to check what is running.")
	}
	return nil
}
