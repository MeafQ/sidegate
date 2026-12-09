package catalogue

import (
	"bytes"
	"encoding/json"
	"errors"
	"math"
	"slices"
	"strings"

	"sidegate/internal/catalogue/internal/yaml"
)

// indentJSON writes v as the page shows a server's text: two-space indents, and every character as
// sent, so a password with an ampersand reads as typed.
func indentJSON(v any) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		panic(err) // Every value here is built of JSON the decoder read.
	}
	return strings.TrimSuffix(buf.String(), "\n")
}

// wrapList is one JSON value as a list of it.
func wrapList(value []byte) json.RawMessage {
	return json.RawMessage(append(append([]byte{'['}, value...), ']'))
}

type xrayText struct {
	Remarks   string            `json:"remarks,omitempty"`
	Outbounds []json.RawMessage `json:"outbounds"`
}

func xrayDocument(remarks string, outbounds []json.RawMessage) string {
	return indentJSON(xrayText{Remarks: remarks, Outbounds: outbounds})
}

type outboundsText struct {
	Outbounds []json.RawMessage `json:"outbounds"`
}

func singBoxRaw(outbounds []json.RawMessage) string { return indentJSON(outboundsText{outbounds}) }

type sip008Text struct {
	Version int               `json:"version"`
	Servers []json.RawMessage `json:"servers"`
}

func sip008Raw(servers []json.RawMessage) string { return indentJSON(sip008Text{1, servers}) }

// clashRaw is a proxies list of these proxies alone, in block style. It writes no more than limit
// bytes and one: text past limit comes back one byte longer than it, for the caller to refuse,
// since expanding aliases may make it far longer than the document it came from.
func clashRaw(proxies []*yaml.Node, limit int64) string {
	seq := &yaml.Node{Kind: yaml.SequenceNode, Tag: "!!seq"}
	for _, p := range proxies {
		seq.Content = append(seq.Content, standalone(p))
	}
	doc := &yaml.Node{Kind: yaml.DocumentNode, Content: []*yaml.Node{{Kind: yaml.MappingNode, Tag: "!!map",
		Content: []*yaml.Node{{Kind: yaml.ScalarNode, Tag: "!!str", Value: "proxies"}, seq}}}}
	w := &cappedWriter{left: limit}
	enc := yaml.NewEncoder(w)
	enc.SetIndent(2)
	err := enc.Encode(doc)
	if err == nil {
		err = enc.Close()
	}
	if err != nil && !w.past {
		panic(err) // Every node here is one the decoder built.
	}
	return w.buf.String()
}

var errPastLimit = errors.New("catalogue: text past its limit")

// cappedWriter keeps what is written up to left bytes, and one byte past them before it fails.
type cappedWriter struct {
	buf  bytes.Buffer
	left int64
	past bool
}

func (w *cappedWriter) Write(p []byte) (int, error) {
	if w.past {
		return 0, errPastLimit
	}
	if int64(len(p)) > w.left {
		n, _ := w.buf.Write(p[:w.left+1])
		w.left, w.past = 0, true
		return n, errPastLimit
	}
	w.left -= int64(len(p))
	return w.buf.Write(p)
}

// standalone copies n with every alias expanded, since its anchor may be elsewhere in the document, and
// with no style or comment, so the copy is plain block YAML.
func standalone(n *yaml.Node) *yaml.Node {
	if n.Kind == yaml.AliasNode && n.Alias != nil {
		return standalone(n.Alias)
	}
	c := &yaml.Node{Kind: n.Kind, Tag: n.Tag, Value: n.Value}
	for _, child := range n.Content {
		c.Content = append(c.Content, standalone(child))
	}
	return c
}

// Combine is one document listing every server of raws, each an Entry.Raw, in their order, so the
// text of a source pasted a server at a time reads as one, and parsing it gives each server back as a
// server of its own. It is false when raws are of more than one format, or of one that can't hold them
// together: two different outbounds of one tag, or a server that another dials through, which one
// sing-box or Clash document would list once, as that other server's hop or as a server it never had.
func Combine(raws []string) (string, bool) {
	if len(raws) == 0 {
		return "", true
	}
	docs := make([][]byte, len(raws))
	for i, raw := range raws {
		docs[i] = bytes.TrimSpace([]byte(raw))
	}
	format := sniff(docs[0])
	for _, d := range docs[1:] {
		if sniff(d) != format {
			return "", false
		}
	}
	if len(raws) == 1 && format != ClashYAML {
		return raws[0], true // A Clash proxy's text also lists each proxy it dials through.
	}
	switch format {
	case ShareLinks:
		lines := make([]string, len(docs))
		for i, d := range docs {
			lines[i] = string(d)
		}
		return strings.Join(lines, "\n"), true
	case XrayJSON:
		return combineXray(docs)
	case SingBoxJSON:
		return combineSingBox(docs)
	case ClashYAML:
		return combineClash(docs)
	case SIP008:
		var servers []json.RawMessage
		for _, d := range docs {
			var doc struct{ Servers []json.RawMessage }
			if json.Unmarshal(d, &doc) != nil {
				return "", false
			}
			servers = append(servers, doc.Servers...)
		}
		return sip008Raw(servers), true
	}
	return "", false
}

// byTag is outbounds with each repeat of an identical tagged one dropped. Two different outbounds of
// one tag can't be listed together, since what dials through that tag would be ambiguous.
func byTag(outbounds []json.RawMessage) ([]json.RawMessage, bool) {
	seen := map[string]string{}
	var out []json.RawMessage
	for _, o := range outbounds {
		var tagged struct{ Tag string }
		var compact bytes.Buffer
		if json.Unmarshal(o, &tagged) != nil || json.Compact(&compact, o) != nil {
			return nil, false
		}
		if tagged.Tag != "" {
			if was, ok := seen[tagged.Tag]; ok {
				if was != compact.String() {
					return nil, false
				}
				continue
			}
			seen[tagged.Tag] = compact.String()
		}
		out = append(out, o)
	}
	return out, true
}

// dialsARoot says one server's closure has a hop of another's root tag. Each closure lists its root
// first. Listed together, that root would be dialed, and so no server of its own.
func dialsARoot(closures [][]json.RawMessage) bool {
	tag := func(o json.RawMessage) string {
		var tagged struct{ Tag string }
		_ = json.Unmarshal(o, &tagged) // byTag refuses what doesn't decode.
		return tagged.Tag
	}
	dialed := map[string]bool{}
	for _, c := range closures {
		for _, o := range c[1:] {
			dialed[tag(o)] = true
		}
	}
	for _, c := range closures {
		if root := tag(c[0]); root != "" && dialed[root] {
			return true
		}
	}
	return false
}

// combineXray lists every config's outbounds in one config when no config has remarks, which would
// name its servers, their tags don't collide, and no server dials through another's root; otherwise it
// lists the configs, each read on its own.
func combineXray(docs [][]byte) (string, bool) {
	configs := make([]xrayText, len(docs))
	closures := make([][]json.RawMessage, len(docs))
	remarked := false
	for i, d := range docs {
		if json.Unmarshal(d, &configs[i]) != nil || len(configs[i].Outbounds) == 0 {
			return "", false
		}
		closures[i] = configs[i].Outbounds
		remarked = remarked || strings.TrimSpace(configs[i].Remarks) != ""
	}
	if merged, ok := byTag(slices.Concat(closures...)); ok && !remarked && !dialsARoot(closures) {
		return indentJSON(outboundsText{merged}), true
	}
	return indentJSON(configs), true
}

func combineSingBox(docs [][]byte) (string, bool) {
	closures := make([][]json.RawMessage, len(docs))
	for i, d := range docs {
		var doc outboundsText
		if json.Unmarshal(d, &doc) != nil || len(doc.Outbounds) == 0 {
			return "", false
		}
		closures[i] = doc.Outbounds
	}
	merged, ok := byTag(slices.Concat(closures...))
	return singBoxRaw(merged), ok && !dialsARoot(closures)
}

// combineClash lists every proxy once. Every proxy a Clash document lists is a server of its own, so it
// is false when a proxy one dials through is no server of raws, which the text would add.
func combineClash(docs [][]byte) (string, bool) {
	seen := map[string]string{}
	roots := map[string]bool{}
	var proxies []*yaml.Node
	var names []string
	for _, d := range docs {
		var root yaml.Node
		if yaml.Unmarshal(d, &root) != nil {
			return "", false
		}
		list, ok := proxyList(&root)
		if !ok || len(list) == 0 {
			return "", false
		}
		for i, n := range list {
			var named struct {
				Name string `yaml:"name"`
			}
			if n.Decode(&named) != nil {
				return "", false
			}
			if i == 0 {
				roots[named.Name] = true
			}
			text := clashRaw([]*yaml.Node{n}, math.MaxInt64) // Raws are clashRaw's own text, so nothing expands.
			if was, ok := seen[named.Name]; ok {
				if was != text {
					return "", false
				}
				continue
			}
			seen[named.Name] = text
			proxies, names = append(proxies, n), append(names, named.Name)
		}
	}
	for _, name := range names {
		if !roots[name] {
			return "", false
		}
	}
	return clashRaw(proxies, math.MaxInt64), true
}
