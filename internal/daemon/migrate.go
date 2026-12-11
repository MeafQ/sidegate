package daemon

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"fmt"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
)

// Schema 20, v0.2.0's, differs from 21 only in a lineage's body: a hop's transport kept a Hysteria hop's
// Salamander password on its own and each TCP mask as fields of its type, where 21 keeps every mask as its
// type and canonical settings. A server's identity is derived anew too: its keys hash a mask's settings,
// and no longer a Salamander bit on every hop. Its revision, which names it to slots, owners, records and
// the running core's outbounds, is kept: the server is the one it was.

// salamanderWire20 and tcpMaskWire20 are what schema 20 kept of a transport's masks.
type salamanderWire20 struct {
	Salamander string          `json:"salamander"`
	TCPMasks   []tcpMaskWire20 `json:"tcpMasks"`
}

type tcpMaskWire20 struct {
	Type         string              `json:"type"`
	Fragment     *fragmentWire20     `json:"fragment"`
	HeaderCustom *headerCustomWire20 `json:"headerCustom"`
}

type fragmentWire20 struct {
	Packets  string   `json:"packets,omitempty"`
	Length   string   `json:"length,omitempty"`
	Delay    string   `json:"delay,omitempty"`
	Lengths  []string `json:"lengths,omitempty"`
	Delays   []string `json:"delays,omitempty"`
	MaxSplit string   `json:"maxSplit,omitempty"`
}

type headerCustomWire20 struct {
	Clients [][]customItemWire20 `json:"clients,omitempty"`
	Servers [][]customItemWire20 `json:"servers,omitempty"`
	Errors  [][]customItemWire20 `json:"errors,omitempty"`
}

// customItemWire20 is one header-custom item. Its packet was decoded bytes, which v0.2.0 sent the core
// as base64, and goes to it so again.
type customItemWire20 struct {
	Delay     string `json:"delay,omitempty"`
	Rand      int32  `json:"rand,omitempty"`
	RandRange string `json:"randRange,omitempty"`
	Capture   string `json:"capture,omitempty"`
	Reuse     string `json:"reuse,omitempty"`
	Packet    []byte `json:"packet,omitempty"`
}

// migrateLineages rewrites every lineage of a schema 20 file as schema 21 keeps it, in tx.
func migrateLineages(ctx context.Context, tx *sql.Tx) error {
	type row struct {
		id, source string
		body       []byte
	}
	var rows []row
	if err := scanAll(ctx, tx, `SELECT id, source, body FROM lineages`, func(r *sql.Rows) error {
		var x row
		err := r.Scan(&x.id, &x.source, &x.body)
		rows = append(rows, x)
		return err
	}); err != nil {
		return err
	}
	for _, r := range rows {
		body, err := lineage20(domain.LineageID(r.id), domain.SourceID(r.source), r.body)
		if err != nil {
			return fmt.Errorf("lineage %s: %w", r.id, err)
		}
		if _, err := tx.ExecContext(ctx, `UPDATE lineages SET body=? WHERE id=?`, body, r.id); err != nil {
			return err
		}
	}
	return nil
}

// lineage20 is a schema 20 lineage body as schema 21 keeps it.
func lineage20(id domain.LineageID, source domain.SourceID, body []byte) ([]byte, error) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(body, &fields); err != nil {
		return nil, err
	}
	var hops []map[string]json.RawMessage
	if raw, ok := fields["hops"]; ok {
		if err := json.Unmarshal(raw, &hops); err != nil {
			return nil, err
		}
	}
	for _, hop := range hops {
		transport, err := transport20(hop["transport"])
		if err != nil {
			return nil, fmt.Errorf("hop %s: %w", string(hop["id"]), err)
		}
		hop["transport"] = transport
	}
	if hops != nil {
		raw, err := json.Marshal(hops)
		if err != nil {
			return nil, err
		}
		fields["hops"] = raw
	}
	raw, err := json.Marshal(fields)
	if err != nil {
		return nil, err
	}
	l, err := decodeLineage(id, source, raw)
	if err != nil {
		return nil, err
	}
	l.Identity = catalogue.Reidentify(l)
	return encodeLineage(l)
}

// transport20 is a schema 20 transport as schema 21 keeps it: its Salamander password the UDP mask a
// parse of it makes, and its TCP masks read as the core's finalmask holds them.
func transport20(raw json.RawMessage) (json.RawMessage, error) {
	var fields map[string]json.RawMessage
	var old salamanderWire20
	if err := json.Unmarshal(raw, &fields); err != nil {
		return nil, err
	}
	if err := json.Unmarshal(raw, &old); err != nil {
		return nil, err
	}
	delete(fields, "salamander")
	delete(fields, "tcpMasks")
	if old.Salamander != "" {
		udp, err := json.Marshal(masksToWire([]domain.Mask{catalogue.SalamanderMask(old.Salamander)}))
		if err != nil {
			return nil, err
		}
		fields["udpMasks"] = udp
	}
	if len(old.TCPMasks) > 0 {
		list := make([]map[string]any, 0, len(old.TCPMasks))
		for _, m := range old.TCPMasks {
			settings, err := m.settings()
			if err != nil {
				return nil, err
			}
			list = append(list, map[string]any{"type": m.Type, "settings": settings})
		}
		doc, err := json.Marshal(list)
		if err != nil {
			return nil, err
		}
		masks, err := catalogue.TCPMasks(doc)
		if err != nil {
			return nil, fmt.Errorf("TCP masks: %w", err)
		}
		if fields["tcpMasks"], err = json.Marshal(masksToWire(masks)); err != nil {
			return nil, err
		}
	}
	return json.Marshal(fields)
}

// settings is the mask's settings as Xray's finalmask holds them, as v0.2.0 sent them to the core.
func (m tcpMaskWire20) settings() (map[string]any, error) {
	switch {
	case m.Type == domain.MaskFragment && m.Fragment != nil && m.HeaderCustom == nil:
		f := m.Fragment
		s := map[string]any{}
		for key, v := range map[string]string{"packets": f.Packets, "length": f.Length, "delay": f.Delay, "maxSplit": f.MaxSplit} {
			if v != "" {
				s[key] = v
			}
		}
		for key, v := range map[string][]string{"lengths": f.Lengths, "delays": f.Delays} {
			if len(v) > 0 {
				s[key] = v
			}
		}
		return s, nil
	case m.Type == domain.MaskHeaderCustom && m.HeaderCustom != nil && m.Fragment == nil:
		c := m.HeaderCustom
		s := map[string]any{}
		for key, sequences := range map[string][][]customItemWire20{"clients": c.Clients, "servers": c.Servers, "errors": c.Errors} {
			if len(sequences) == 0 {
				continue
			}
			out := make([][]map[string]any, 0, len(sequences))
			for _, items := range sequences {
				sequence := make([]map[string]any, 0, len(items))
				for _, i := range items {
					sequence = append(sequence, i.settings())
				}
				out = append(out, sequence)
			}
			s[key] = out
		}
		return s, nil
	}
	return nil, fmt.Errorf("a TCP mask of type %q that schema 20 never kept", m.Type)
}

func (i customItemWire20) settings() map[string]any {
	s := map[string]any{}
	for key, v := range map[string]string{"delay": i.Delay, "randRange": i.RandRange, "capture": i.Capture, "reuse": i.Reuse} {
		if v != "" {
			s[key] = v
		}
	}
	if i.Rand != 0 {
		s["rand"] = i.Rand
	}
	if len(i.Packet) > 0 {
		s["type"], s["packet"] = "base64", base64.StdEncoding.EncodeToString(i.Packet)
	}
	return s
}
