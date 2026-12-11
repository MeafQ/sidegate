package catalogue

import (
	"bytes"
	"encoding/json"
	"io"
	"reflect"
	"strconv"
	"strings"
	"sync"

	"sidegate/internal/domain"
)

// The parts of a stream Xray reads as one JSON value of its own, a finalmask and an XHTTP extra, are
// read here the way the core reads them, into a copy of its own config type: each key matched to a
// field without regard to case with the last one winning, as encoding/json does, every key the core
// has no field for dropped, as it ignores them, and every value of the wrong kind refused, as it
// refuses the config. What is kept is the canonical form: the fields the core read, in its spelling,
// with sorted keys. A share link's fm and extra are in no node budget, so these are bounded here.
const (
	maxJSONDepth   = 64
	maxJSONNodes   = 4096
	maxJSONList    = 16 // Entries of any list.
	maxJSONNesting = 8  // How deep a type may hold itself, as a custom transform does.
	maxJSONBytes   = 64 << 10
)

// jsonNode is one JSON value as it was sent, with an object's members in order.
type jsonNode struct {
	kind    byte // '{', '[', '"', '0' for a number, 'b' for a bool, 'n' for null.
	members []jsonMember
	items   []jsonNode
	text    string // A string, or a number's literal.
	b       bool
}

type jsonMember struct {
	key   string
	value jsonNode
}

// readJSON reads the one JSON value raw holds within maxJSONBytes, maxJSONDepth and maxJSONNodes.
func readJSON(raw []byte) (jsonNode, bool) {
	if len(raw) > maxJSONBytes {
		return jsonNode{}, false
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	nodes := 0
	n, ok := readNode(dec, 0, &nodes)
	if !ok {
		return jsonNode{}, false
	}
	_, err := dec.Token()
	return n, err == io.EOF
}

func readNode(dec *json.Decoder, depth int, nodes *int) (jsonNode, bool) {
	if *nodes++; *nodes > maxJSONNodes || depth > maxJSONDepth {
		return jsonNode{}, false
	}
	t, err := dec.Token()
	if err != nil {
		return jsonNode{}, false
	}
	switch t := t.(type) {
	case json.Delim:
		if t == '{' {
			n := jsonNode{kind: '{'}
			for dec.More() {
				k, err := dec.Token()
				key, isKey := k.(string)
				if err != nil || !isKey {
					return jsonNode{}, false
				}
				v, ok := readNode(dec, depth+1, nodes)
				if !ok {
					return jsonNode{}, false
				}
				n.members = append(n.members, jsonMember{key, v})
			}
			_, err := dec.Token()
			return n, err == nil
		}
		if t == '[' {
			n := jsonNode{kind: '['}
			for dec.More() {
				v, ok := readNode(dec, depth+1, nodes)
				if !ok {
					return jsonNode{}, false
				}
				n.items = append(n.items, v)
			}
			_, err := dec.Token()
			return n, err == nil
		}
	case string:
		return jsonNode{kind: '"', text: t}, true
	case json.Number:
		return jsonNode{kind: '0', text: string(t)}, true
	case bool:
		return jsonNode{kind: 'b', b: t}, true
	case nil:
		return jsonNode{kind: 'n'}, true
	}
	return jsonNode{}, false
}

// holds reports whether an object anywhere in n has a member named key, in any case.
func (n jsonNode) holds(key string) bool {
	for _, m := range n.members {
		if strings.EqualFold(m.key, key) || m.value.holds(key) {
			return true
		}
	}
	for _, i := range n.items {
		if i.holds(key) {
			return true
		}
	}
	return false
}

// member is the value of n's last member named key in any case, as encoding/json keeps it.
func (n jsonNode) member(key string) (jsonNode, bool) {
	var v jsonNode
	found := false
	for _, m := range n.members {
		if strings.EqualFold(m.key, key) {
			v, found = m.value, true
		}
	}
	return v, found
}

// stringMember is the value of n's last member named key in any case that isn't null, the value
// encoding/json keeps for a string field: null leaves one as it was. It is of kind 0 when there is none.
func (n jsonNode) stringMember(key string) jsonNode {
	var v jsonNode
	for _, m := range n.members {
		if strings.EqualFold(m.key, key) && m.value.kind != 'n' {
			v = m.value
		}
	}
	return v
}

// canonicalValue is a type that reads its own JSON, null included, as one of Xray's own types does,
// and gives its canonical value. Its zero value is the one asked.
type canonicalValue interface {
	canonical(n jsonNode) (any, bool)
}

var canonicalType = reflect.TypeFor[canonicalValue]()

// canonical reads n into a value of type t, and returns its canonical value: a map for an object,
// a slice for a list, a string, a bool, or a json.Number.
func canonical(t reflect.Type, n jsonNode) (any, bool) {
	return canonicalAt(t, n, map[reflect.Type]int{}, nil)
}

// canonicalAt reads n as canonical does. into is the canonical value an earlier member of the same name
// left, nil when none: encoding/json decodes an object into the struct or map a field already holds,
// keeping what n doesn't set, where it replaces every other value whole.
func canonicalAt(t reflect.Type, n jsonNode, nesting map[reflect.Type]int, into any) (any, bool) {
	if t.Kind() != reflect.Pointer && t.Implements(canonicalType) {
		return reflect.Zero(t).Interface().(canonicalValue).canonical(n)
	}
	out, _ := into.(map[string]any)
	if out == nil {
		out = map[string]any{}
	}
	switch t.Kind() {
	case reflect.Pointer:
		return canonicalAt(t.Elem(), n, nesting, into)
	case reflect.String:
		return n.text, n.kind == '"'
	case reflect.Bool:
		return n.b, n.kind == 'b'
	case reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64, reflect.Int:
		v, err := strconv.ParseInt(n.text, 10, t.Bits())
		return json.Number(strconv.FormatInt(v, 10)), n.kind == '0' && err == nil
	case reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Uint:
		v, err := strconv.ParseUint(n.text, 10, t.Bits())
		return json.Number(strconv.FormatUint(v, 10)), n.kind == '0' && err == nil
	case reflect.Slice:
		if n.kind != '[' || len(n.items) > maxJSONList {
			return nil, false
		}
		list := make([]any, 0, len(n.items))
		for _, item := range n.items {
			if item.kind == 'n' {
				return nil, false
			}
			v, ok := canonicalAt(t.Elem(), item, nesting, nil)
			if !ok {
				return nil, false
			}
			list = append(list, v)
		}
		return list, true
	case reflect.Map:
		if n.kind != '{' || t.Key().Kind() != reflect.String {
			return nil, false
		}
		for _, m := range n.members {
			v, ok := any(""), true
			if m.value.kind != 'n' {
				v, ok = canonicalAt(t.Elem(), m.value, nesting, nil) // Each entry is decoded anew.
			}
			if !ok {
				return nil, false
			}
			out[m.key] = v
		}
		return out, true
	case reflect.Struct:
		if n.kind != '{' {
			return nil, false
		}
		if nesting[t]++; nesting[t] > maxJSONNesting {
			return nil, false
		}
		defer func() { nesting[t]-- }()
		for _, m := range n.members {
			f, known := fieldOf(t, m.key)
			if !known {
				continue // The core ignores a key it has no field for.
			}
			switch {
			case m.value.kind != 'n' || f.typ.Kind() != reflect.Pointer && f.typ.Implements(canonicalType):
				v, ok := canonicalAt(f.typ, m.value, nesting, out[f.name])
				if !ok {
					return nil, false
				}
				out[f.name] = v
				if f.typ.Kind() != reflect.Pointer && f.typ != packetType && zero(v) {
					delete(out, f.name) // The core reads it as if it were not there.
				}
			case f.nils:
				delete(out, f.name)
			}
			// Null leaves any other field as it was. A type that reads its own JSON reads null too.
		}
		return out, true
	}
	return nil, false
}

var packetType = reflect.TypeFor[packet]()

// zero reports a canonical value that decodes into the zero value of its field.
func zero(v any) bool {
	switch v := v.(type) {
	case string:
		return v == ""
	case bool:
		return !v
	case json.Number:
		return v == "0"
	case []any:
		return len(v) == 0
	case map[string]any:
		return len(v) == 0
	}
	return false
}

type jsonField struct {
	name string // Xray's spelling.
	typ  reflect.Type
	nils bool // Null sets it to nil.
}

var fieldCache sync.Map // reflect.Type to []jsonField.

// fieldOf is t's field that encoding/json decodes key into: the one whose name equals it without
// regard to case. Xray's own types hold no two such names.
func fieldOf(t reflect.Type, key string) (jsonField, bool) {
	fields, ok := fieldCache.Load(t)
	if !ok {
		var list []jsonField
		for i := range t.NumField() {
			sf := t.Field(i)
			name, _, _ := strings.Cut(sf.Tag.Get("json"), ",")
			if !sf.IsExported() || name == "-" {
				continue
			}
			k := sf.Type.Kind()
			list = append(list, jsonField{name: cmpOr(name, sf.Name), typ: sf.Type,
				nils: k == reflect.Pointer || k == reflect.Slice || k == reflect.Map || k == reflect.Interface})
		}
		fields, _ = fieldCache.LoadOrStore(t, list)
	}
	for _, f := range fields.([]jsonField) {
		if strings.EqualFold(f.name, key) {
			return f, true
		}
	}
	return jsonField{}, false
}

func cmpOr(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

// canonicalJSON reads n as t and encodes what it kept, which decodes into t as n did.
func canonicalJSON(t reflect.Type, n jsonNode) (string, bool) {
	v, ok := canonical(t, n)
	if !ok {
		return "", false
	}
	return encodeCanonical(v)
}

// encodeCanonical writes v with sorted keys and no HTML escapes.
func encodeCanonical(v any) (string, bool) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if enc.Encode(v) != nil {
		return "", false
	}
	return strings.TrimSuffix(buf.String(), "\n"), true
}

// xrayRange is Xray's Int32Range: a number, or a string of one number or of two in either order, with
// an empty string or null zero. Its canonical value is the number when both ends are one, else
// "low-high". A finalmask's are counts, lengths and delays, so maskRange refuses a negative end.
type xrayRange struct{ low, high int64 }

// maskRange is an xrayRange of no negative end.
type maskRange xrayRange

func (maskRange) canonical(n jsonNode) (any, bool) {
	r, ok := readRange(n)
	return r.value(), ok && r.low >= 0
}

func (r *maskRange) UnmarshalJSON(data []byte) error {
	if err := (*xrayRange)(r).UnmarshalJSON(data); err != nil || r.low < 0 {
		return reject(CodeMalformedEntry, "range")
	}
	return nil
}

func (xrayRange) canonical(n jsonNode) (any, bool) {
	r, ok := readRange(n)
	return r.value(), ok
}

func (r *xrayRange) UnmarshalJSON(data []byte) error {
	n, ok := readJSON(data)
	if ok {
		*r, ok = readRange(n)
	}
	if !ok {
		return reject(CodeMalformedEntry, "range")
	}
	return nil
}

// readRange reads a range as Int32Range.UnmarshalJSON does, refusing an end outside int32, which the
// core would cut.
func readRange(n jsonNode) (xrayRange, bool) {
	switch n.kind {
	case 'n':
		return xrayRange{}, true
	case '0':
		v, err := strconv.ParseInt(n.text, 10, 32)
		return xrayRange{v, v}, err == nil
	case '"':
	default:
		return xrayRange{}, false
	}
	s := n.text
	if s == "" {
		return xrayRange{}, true
	}
	if v, err := strconv.ParseInt(s, 10, 32); err == nil {
		return xrayRange{v, v}, true
	}
	// "-1-5" and "-5--1" split after the second dash, as ParseRangeString does.
	at := strings.IndexByte(s[min(1, len(s)):], '-') + min(1, len(s))
	if at < 1 || at >= len(s) {
		return xrayRange{}, false
	}
	a, err1 := strconv.ParseInt(s[:at], 10, 32)
	b, err2 := strconv.ParseInt(s[at+1:], 10, 32)
	if err1 != nil || err2 != nil {
		return xrayRange{}, false
	}
	return xrayRange{min(a, b), max(a, b)}, true
}

func (r xrayRange) value() any {
	if r.low == r.high {
		return json.Number(strconv.FormatInt(r.low, 10))
	}
	return strconv.FormatInt(r.low, 10) + "-" + strconv.FormatInt(r.high, 10)
}

// portList is Xray's PortList: a number, or a string of ports and ranges, of what domain.HopPorts
// passes, with null none. A port read from the core's environment, which env: names, is refused: a
// server says where it is itself.
type portList string

func (portList) canonical(n jsonNode) (any, bool) {
	var v any
	switch n.kind {
	case 'n':
		return "", true
	case '0':
		u, err := strconv.ParseUint(n.text, 10, 32)
		if err != nil {
			return nil, false
		}
		v = json.Number(strconv.FormatUint(u, 10))
	case '"':
		v = n.text
	default:
		return nil, false
	}
	_, ok := domain.HopPorts(v)
	return v, ok
}

// packet is the bytes of a mask item as sent, which Xray reads by the item's type
// (PraseByteSlice): a list of bytes, or a string. Null is kept: the core counts it as a packet.
type packet json.RawMessage

func (packet) canonical(n jsonNode) (any, bool) {
	switch n.kind {
	case 'n':
		return nil, true
	case '"':
		return n.text, true
	case '[':
		out := make([]any, 0, len(n.items))
		for _, item := range n.items {
			v, err := strconv.ParseUint(item.text, 10, 8)
			if item.kind != '0' || err != nil {
				return nil, false
			}
			out = append(out, json.Number(strconv.FormatUint(v, 10)))
		}
		return out, true
	}
	return nil, false
}

func (p *packet) UnmarshalJSON(data []byte) error {
	*p = append((*p)[:0], data...)
	return nil
}
