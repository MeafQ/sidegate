package daemon

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"slices"
	"strings"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
	"sidegate/internal/rulelist"
)

// migrations bring a file up one schema version each: migrations[i] takes oldestSchemaVersion+i to the
// next. migrate runs every step a file owes in one transaction, so a step that fails leaves the file as
// it was.
var migrations = [...]func(context.Context, *sql.Tx) error{
	migrateRemote,         // 21, v0.3.0's, to 22.
	migrateIngresses,      // 22, the v0.4 dev builds', to 23.
	migrateRetireRemote,   // 23, the v0.4 dev builds', to 24.
	migrateSmartDNS,       // 24, v0.4.0's, to 25.
	migrateMultiNetwork,   // 25, v0.5.0-rc.1's, to 26.
	migrateSharedNetworks, // 26, v0.5.0-rc.2's to rc.4's, to 27.
	migrateReserved,       // 27 to 28.
	migrateSkipped,        // 28 to 29.
	migrateWhole,          // 29 to 30.
	migrateValidators,     // 30 to 31.
}

// Schema 21 differs from 22 only in lacking the remote_devices table, which 24 drops again, so the step
// adds nothing.
func migrateRemote(context.Context, *sql.Tx) error { return nil }

// Schema 22 differs from 23 only in how a slot's allocation is encoded. 22's has no kind: the host slot's
// is {"host":true,"scope":…}, and any other a VPN Client's, which a build older than 21 may have written
// with its binding's phase, or without unrouted. 23 tags every allocation with its ingress kind, in
// encodeAllocation's one encoding, and reads no other.

// legacyAllocation is every allocation schemas 21 and 22 hold, read as their builds read it: the host
// slot's by its host field alone, and any field they didn't know skipped.
type legacyAllocation struct {
	Host           bool             `json:"host"`
	Scope          scopeWire        `json:"scope"`
	Ordinal        uint8            `json:"ordinal"`
	Tunnel         string           `json:"tunnel"`
	PeerListenPort uint16           `json:"peerPort"`
	TPROXYPort     uint16           `json:"tproxyPort"`
	Keys           domain.SlotKeys  `json:"keys"`
	NetworkID      domain.NetworkID `json:"networkId"`
	Unrouted       bool             `json:"unrouted"`
}

// migrateIngresses brings a schema 22 file to 23, in tx: each slot's allocation, rewritten tagged.
func migrateIngresses(ctx context.Context, tx *sql.Tx) error {
	return rewriteAllocations(ctx, tx, retagAllocation)
}

// Read the complete set, including pending deletions, before updating the table.
// A nil result leaves the row untouched.
func rewriteAllocations(ctx context.Context, tx *sql.Tx, convert func([]byte) ([]byte, error)) error {
	type slot struct {
		id         string
		allocation []byte
	}
	var slots []slot
	if err := scanAll(ctx, tx, `SELECT id, allocation FROM slots ORDER BY id`, func(r *sql.Rows) error {
		var s slot
		if err := r.Scan(&s.id, &s.allocation); err != nil {
			return err
		}
		slots = append(slots, s)
		return nil
	}); err != nil {
		return err
	}
	for _, s := range slots {
		allocation, err := convert(s.allocation)
		if err != nil {
			return fmt.Errorf("slot %s allocation: %w", s.id, err)
		}
		if allocation == nil {
			continue
		}
		if _, err := tx.ExecContext(ctx, `UPDATE slots SET allocation=? WHERE id=?`, allocation, s.id); err != nil {
			return err
		}
	}
	return nil
}

// retagAllocation is a schema 22 allocation in schema 23's encoding.
func retagAllocation(data []byte) ([]byte, error) {
	var w legacyAllocation
	if err := json.Unmarshal(data, &w); err != nil {
		return nil, err
	}
	if w.Host {
		return encodeAllocation(domain.HostAllocation(), domain.HostScope(w.Scope))
	}
	tunnel, err := netip.ParsePrefix(w.Tunnel)
	if err != nil {
		return nil, err
	}
	return encodeAllocation(domain.Allocation{Ordinal: w.Ordinal, Tunnel: tunnel, PeerListenPort: w.PeerListenPort,
		TPROXYPort: w.TPROXYPort, Keys: w.Keys, NetworkID: w.NetworkID, Unrouted: w.Unrouted}, domain.HostScope{})
}

// Schema 24 differs from 23 only in lacking remote access through a relay: it has no remote_devices table,
// no remote key in the settings row, no relay secrets and no receipt of a remote write. Everything else
// stays as it is, the settings' channelRevision among it.

// remoteSecretRefs are the secrets only remote access held: its noise key and the relay's tags.
var remoteSecretRefs = []string{"remote/noise-key", "remote/gw-tag", "remote/cl-tag"}

// remoteReasons are the refusals only a remote write answered with.
var remoteReasons = []string{"localOnly", "secretDenied", "remoteEvents", "remoteOff", "badRelayUrl", "badRelaySecret", "deviceGone", "pairingsFull"}

// migrateRetireRemote brings a schema 23 file to 24, in tx: the paired devices, the remote settings, the
// remote secrets and the receipts of remote writes go, and the file owes the erase that wipes them from
// its free pages and WAL.
func migrateRetireRemote(ctx context.Context, tx *sql.Tx) error {
	forgot := false
	var devices int
	if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM sqlite_schema WHERE type='table' AND name='remote_devices'`).Scan(&devices); err != nil {
		return err
	}
	if devices > 0 {
		if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM remote_devices`).Scan(&devices); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `DROP TABLE remote_devices`); err != nil {
			return err
		}
		forgot = devices > 0
	}

	var body []byte
	switch err := tx.QueryRowContext(ctx, `SELECT body FROM settings WHERE id=1`).Scan(&body); {
	case err == nil:
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(body, &fields); err != nil {
			return fmt.Errorf("settings: %w", err)
		}
		if _, ok := fields["remote"]; ok {
			delete(fields, "remote")
			if body, err = json.Marshal(fields); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `UPDATE settings SET body=? WHERE id=1`, body); err != nil {
				return err
			}
			forgot = true
		}
	case !errors.Is(err, sql.ErrNoRows):
		return err
	}

	for _, ref := range remoteSecretRefs {
		r, err := tx.ExecContext(ctx, `DELETE FROM secrets WHERE ref=?`, ref)
		if err != nil {
			return err
		}
		if n, err := r.RowsAffected(); err != nil {
			return err
		} else if n > 0 {
			forgot = true
		}
	}

	var receipts []string
	if err := scanAll(ctx, tx, `SELECT request, body FROM request_receipts WHERE body IS NOT NULL`, func(r *sql.Rows) error {
		var request string
		var body []byte
		if err := r.Scan(&request, &body); err != nil {
			return err
		}
		if remoteAnswer(body) {
			receipts = append(receipts, request)
		}
		return nil
	}); err != nil {
		return err
	}
	for _, request := range receipts {
		if _, err := tx.ExecContext(ctx, `DELETE FROM request_receipts WHERE request=?`, request); err != nil {
			return err
		}
		forgot = true
	}

	if forgot {
		_, err := tx.ExecContext(ctx, `INSERT INTO meta VALUES(?,1) ON CONFLICT(key) DO UPDATE SET value=1`, eraseOwedKey)
		return err
	}
	return nil
}

// remoteAnswer is whether a receipt's body answered a remote write: remote access's view, a paired
// device's, the devices an unpairing took, or a refusal only a remote write gave.
func remoteAnswer(body []byte) bool {
	var fields map[string]json.RawMessage
	if json.Unmarshal(body, &fields) != nil {
		return false
	}
	has := func(key string) bool { _, ok := fields[key]; return ok }
	switch {
	case has("noisePubkey"), has("pairedBy") && has("allowSecrets"), len(fields) == 1 && has("deleted"):
		return true
	case has("reason"):
		var reason, message string
		json.Unmarshal(fields["reason"], &reason)
		json.Unmarshal(fields["message"], &message)
		return slices.Contains(remoteReasons, reason) || strings.HasPrefix(message, "A device")
	}
	return false
}

// Schema 25 admits kind "smartDns" in slots.allocation. Existing rows stay
// unchanged. The version keeps v0.4.0 from opening a file it cannot decode.
func migrateSmartDNS(context.Context, *sql.Tx) error { return nil }

// Schema 27 allows disjoint client lists on a shared bridge. The encoding
// stays the same, but older builds cannot safely serve those allocations.
func migrateSharedNetworks(context.Context, *sql.Tx) error { return nil }

// Schema 28 has no rule entry in 198.18.0.0/15, which Network answers now come from and v0.4.0 took as
// public. An entry wider than that keeps the rest of it, in a ruleset of its own where the rule has no room
// for that many entries. A rule left with nothing to match goes, and its service in every slot on the route
// ends. Nor has it the plan generations 27 reserved a block at a time.
func migrateReserved(ctx context.Context, tx *sql.Tx) error {
	if _, err := tx.ExecContext(ctx, `DELETE FROM meta WHERE key='runtime_generation'`); err != nil {
		return err
	}
	type route struct {
		id   string
		body []byte
	}
	var routes []route
	if err := scanAll(ctx, tx, `SELECT id, body FROM routes ORDER BY id`, func(r *sql.Rows) error {
		var row route
		err := r.Scan(&row.id, &row.body)
		routes = append(routes, row)
		return err
	}); err != nil {
		return err
	}
	const onRoute = ` WHERE rule=?1 AND slot IN (SELECT id FROM slots WHERE json_extract(CAST(intent AS TEXT), '$.exit.route')=?2)`
	now := time.Now().UnixMilli()
	for _, row := range routes {
		var w routeWire
		if err := json.Unmarshal(row.body, &w); err != nil {
			return fmt.Errorf("route %s: %w", row.id, err)
		}
		gone, moved, changed := w.dropReserved()
		if !changed {
			continue
		}
		for i, parts := range moved {
			rule := &w.Rules[i]
			if len(rule.Refs) == domain.MaxRefs {
				return fmt.Errorf("route %s: rule %s has no room for the %d ranges that take the place of one holding %s, nor for a ruleset of them; take a ruleset out of it before the update",
					row.id, rule.ID, len(parts), domain.SmartDNSRange)
			}
			id, err := keepRanges(ctx, tx, parts, now)
			if err != nil {
				return err
			}
			rule.Refs = append(rule.Refs, sliceRefWire{Source: id})
		}
		body, err := json.Marshal(w)
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE routes SET revision=revision+1, body=? WHERE id=?`, body, row.id); err != nil {
			return err
		}
		for _, rule := range gone {
			if _, err := tx.ExecContext(ctx, `INSERT INTO landings(slot, rule, at) SELECT slot, rule, ?3 FROM rule_routes`+onRoute, string(rule), row.id, now); err != nil {
				return err
			}
			for _, table := range []string{"rule_routes", "rule_pending"} {
				if _, err := tx.ExecContext(ctx, `DELETE FROM `+table+onRoute, string(rule), row.id); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

// Schema 29 counts what a list skipped by why. Pasted text only ever skipped IPv6. A feed's one count stands
// as invalid until its next read, which is of the whole body, splits it. A receipt keeps its one count: only
// the page that first read the answer sends its key again.
func migrateSkipped(ctx context.Context, tx *sql.Tx) error {
	for _, statement := range []string{
		`ALTER TABLE match_slices RENAME COLUMN skipped TO skipped_invalid`,
		`ALTER TABLE match_slices ADD COLUMN skipped_ipv6 INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE match_slices ADD COLUMN skipped_pattern INTEGER NOT NULL DEFAULT 0`,
		`UPDATE match_slices SET skipped_ipv6=skipped_invalid, skipped_invalid=0 WHERE source_id IN (SELECT id FROM match_sources WHERE kind='manual')`,
		`UPDATE match_source_fetches SET etag='', last_modified=''`,
	} {
		if _, err := tx.ExecContext(ctx, statement); err != nil {
			return err
		}
	}
	return nil
}

// Schema 30 differs from 29 only in that a Network's allocation can name bridges it has everyone on. One that
// names none reads as it did, and an older build has to refuse the file rather than the row, so the step
// changes nothing.
func migrateWhole(context.Context, *sql.Tx) error { return nil }

// Schema 31 has a server for each Reality server name a feed lists on one connection, where 30 kept one for
// them all. The next fetch of each source reads the whole document, since a 304 would leave the rest out.
func migrateValidators(ctx context.Context, tx *sql.Tx) error {
	states := map[string]catalogue.FetchState{}
	if err := scanAll(ctx, tx, `SELECT source, body FROM fetch_state`, func(r *sql.Rows) error {
		var source string
		var body []byte
		if err := r.Scan(&source, &body); err != nil {
			return err
		}
		var state catalogue.FetchState
		if err := state.UnmarshalBinary(body); err != nil {
			return fmt.Errorf("source %s fetch state: %w", source, err)
		}
		states[source] = state
		return nil
	}); err != nil {
		return err
	}
	for source, state := range states {
		body, err := state.WithoutValidators().MarshalBinary()
		if err != nil {
			return fmt.Errorf("source %s fetch state: %w", source, err)
		}
		if _, err := tx.ExecContext(ctx, `UPDATE fetch_state SET body=? WHERE source=?`, body, source); err != nil {
			return err
		}
	}
	return nil
}

// dropReserved leaves each rule the entries this build admits. It says which rules had no other, whether any
// entry changed, and by its place what a rule left has no room for.
func (w *routeWire) dropReserved() (gone []domain.RuleID, moved map[int][]string, changed bool) {
	rules := w.Rules[:0]
	moved = map[int][]string{}
	for _, rule := range w.Rules {
		if slices.ContainsFunc(rule.Inline, func(e string) bool { return !rulelist.Canonical(e) }) {
			var parts []string
			rule.Inline, parts = publicEntries(rule.Inline)
			changed = true
			if len(rule.Inline)+len(parts)+len(rule.Refs) == 0 {
				gone = append(gone, rule.ID)
				continue
			}
			if len(parts) > 0 {
				moved[len(rules)] = parts
			}
		}
		rules = append(rules, rule)
	}
	w.Rules = rules
	return gone, moved, changed
}

// publicEntries is what this build admits of a rule's entries, each once. The parts of wider ones are moved
// where they would take the rule past its room.
func publicEntries(inline []string) (entries, moved []string) {
	var whole, split []string
	bytes := 0
	for _, e := range inline {
		for _, part := range rulelist.Public(e) {
			if part == e {
				whole = append(whole, e)
			} else if !slices.Contains(moved, part) && !slices.Contains(inline, part) {
				moved = append(moved, part)
			}
			if !slices.Contains(split, part) {
				split, bytes = append(split, part), bytes+len(part)+1
			}
		}
	}
	if len(split) > domain.MaxInline || bytes > domain.MaxInlineBytes {
		return whole, moved
	}
	return split, nil
}

// keepRanges makes ranges a pasted ruleset, named for what they are, as schema 27 stores one.
func keepRanges(ctx context.Context, tx *sql.Tx, ranges []string, now int64) (domain.MatchSourceID, error) {
	text := strings.Join(ranges, "\n")
	set, err := rulelist.Parse(text, true)
	if err != nil {
		return "", err
	}
	base := "Around " + domain.SmartDNSRange
	name := base
	for n := 2; ; n++ {
		var taken int
		if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM match_sources WHERE name_key=?`, nameKey(name)).Scan(&taken); err != nil {
			return "", err
		}
		if taken == 0 {
			break
		}
		name = fmt.Sprintf("%s %d", base, n)
	}
	id := newListID()
	if _, err := tx.ExecContext(ctx, `INSERT INTO match_sources(id, revision, name, name_key, kind, manual_text) VALUES(?,1,?,?,'manual',?)`,
		string(id), name, nameKey(name), text); err != nil {
		return "", err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO match_slices(source_id, slice, digest, domains, ips, skipped, updated_at, failure) VALUES(?,'',?,?,?,0,?,'')`,
		string(id), set.Digest, lines(set.Domains), lines(set.IPs), now)
	return id, err
}

// Schema 26 stores the bridge selection. Gateway addresses now come from discovery.
func migrateMultiNetwork(ctx context.Context, tx *sql.Tx) error {
	if err := rewriteAllocations(ctx, tx, multiNetworkAllocation); err != nil {
		return err
	}
	// Only obsolete slot answers are unsafe to replay. A VPN Client's
	// unifi.interface is still part of its view.
	_, err := tx.ExecContext(ctx, `DELETE FROM request_receipts
		WHERE CASE WHEN json_valid(CAST(body AS TEXT)) THEN
			json_type(CAST(body AS TEXT), '$.ingress.interface') IS NOT NULL OR
			json_type(CAST(body AS TEXT), '$.smartDns.bridge') IS NOT NULL
		END`)
	return err
}

func multiNetworkAllocation(data []byte) ([]byte, error) {
	var old struct {
		Kind       string           `json:"kind"`
		Ordinal    uint8            `json:"ordinal"`
		Interface  string           `json:"interface"`
		Address    netip.Addr       `json:"address"`
		DNSPort    uint16           `json:"dnsPort"`
		TPROXYPort uint16           `json:"tproxyPort"`
		Port       uint16           `json:"port"`
		Allow      string           `json:"allow"`
		Username   string           `json:"username"`
		Password   domain.SecretRef `json:"password"`
		UDP        bool             `json:"udp"`
		Target     string           `json:"target"`
		TargetPort uint16           `json:"targetPort"`
		Network    string           `json:"network"`
	}
	if err := json.Unmarshal(data, &old); err != nil {
		return nil, err
	}
	kind, ok := ingressKind(old.Kind)
	if !ok {
		return nil, fmt.Errorf("unknown allocation kind %q", old.Kind)
	}
	if kind == domain.IngressGateway || kind == domain.IngressVPNClient {
		return nil, nil
	}
	if !domain.LANBridge(old.Interface) || !old.Address.Is4() || !old.Address.IsGlobalUnicast() {
		return nil, errors.New("invalid LAN bridge or gateway address")
	}
	in := domain.Ingress{Kind: kind, Interfaces: old.Interface, Port: old.Port, Allow: old.Allow,
		Username: old.Username, Password: old.Password, UDP: old.UDP, Target: old.Target, TargetPort: old.TargetPort, Network: old.Network}
	return encodeAllocation(domain.Allocation{Ordinal: old.Ordinal, Ingress: in, DNSPort: old.DNSPort, TPROXYPort: old.TPROXYPort}, domain.HostScope{})
}
