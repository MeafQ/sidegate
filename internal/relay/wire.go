// Package relay is the remote-access relay, wire protocol v1: one gateway seat and many client sockets per
// gateway id, joined by binary frames the relay never decrypts. cmd/sidegate-relay serves it, and
// relay/cloudflare speaks the same contract. The package holds no gateway state beyond the sockets.
//
// Frames, each one binary WebSocket message:
//
//	0x01 DATA          [0x01][connId u32 BE][payload]  both ways; a client's connId is overwritten by the relay
//	0x02 PEER_JOINED   [0x02][connId u32 BE]           relay to gateway
//	0x03 PEER_LEFT     [0x03][connId u32 BE]           relay to gateway
//	0x04 GATEWAY_UP    [0x04][version, UTF-8]          relay to client
//	0x05 GATEWAY_DOWN  [0x05]                          relay to client
//	0x06 KICK          [0x06][connId u32 BE]           gateway to relay: closes that client with 4003
//
// A text message "ping" is answered "pong"; any other text closes the socket with 1003.
package relay

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/binary"
	"encoding/hex"
	"regexp"
	"strconv"
	"strings"
)

// Proto is the wire protocol version /relay.json announces.
const Proto = 1

const (
	FrameData        byte = 0x01
	FramePeerJoined  byte = 0x02
	FramePeerLeft    byte = 0x03
	FrameGatewayUp   byte = 0x04
	FrameGatewayDown byte = 0x05
	FrameKick        byte = 0x06
)

// Close codes the relay sends.
const (
	CloseReplaced = 4001 // a newer gateway took the seat
	CloseKicked   = 4003 // the gateway kicked this client
)

// HeaderSize is a DATA frame's type byte and connId.
const HeaderSize = 5

var gatewayIDPattern = regexp.MustCompile(`^[a-zA-Z0-9_-]{8,64}$`)

// ValidGatewayID reports whether id is a well-formed gateway id.
func ValidGatewayID(id string) bool { return gatewayIDPattern.MatchString(id) }

func tag(secret []byte, kind, gatewayID string) string {
	m := hmac.New(sha256.New, secret)
	m.Write([]byte(kind))
	m.Write([]byte(gatewayID))
	return hex.EncodeToString(m.Sum(nil))
}

// GatewayTag is hex(HMAC-SHA256(secret, "gw" || gatewayID)), the gateway's bearer token.
func GatewayTag(secret []byte, gatewayID string) string { return tag(secret, "gw", gatewayID) }

// ClientTag is hex(HMAC-SHA256(secret, "cl" || gatewayID)), what a client presents to reach that gateway.
func ClientTag(secret []byte, gatewayID string) string { return tag(secret, "cl", gatewayID) }

func tagEqual(want, got string) bool {
	return subtle.ConstantTimeCompare([]byte(want), []byte(got)) == 1
}

// DataFrame builds a DATA frame.
func DataFrame(connID uint32, payload []byte) []byte {
	out := make([]byte, HeaderSize+len(payload))
	out[0] = FrameData
	binary.BigEndian.PutUint32(out[1:], connID)
	copy(out[HeaderSize:], payload)
	return out
}

// ConnFrame builds a PEER_JOINED, PEER_LEFT or KICK frame.
func ConnFrame(kind byte, connID uint32) []byte {
	out := make([]byte, HeaderSize)
	out[0] = kind
	binary.BigEndian.PutUint32(out[1:], connID)
	return out
}

// GatewayUpFrame builds GATEWAY_UP with the gateway's version.
func GatewayUpFrame(version string) []byte { return append([]byte{FrameGatewayUp}, version...) }

// ConnID reads a frame's connId; ok is false when the frame is too short to carry one.
func ConnID(frame []byte) (uint32, bool) {
	if len(frame) < HeaderSize {
		return 0, false
	}
	return binary.BigEndian.Uint32(frame[1:HeaderSize]), true
}

var releaseVersion = regexp.MustCompile(`^v(\d+)\.(\d+)\.(\d+)$`)

// parseVersion reads a release tag vX.Y.Z.
func parseVersion(v string) ([3]int, bool) {
	m := releaseVersion.FindStringSubmatch(v)
	if m == nil {
		return [3]int{}, false
	}
	var out [3]int
	for i := range out {
		n, err := strconv.Atoi(m[i+1])
		if err != nil || len(m[i+1]) > 9 {
			return [3]int{}, false
		}
		out[i] = n
	}
	return out, true
}

// atLeast reports whether release tag v is min or newer; both must parse.
func atLeast(v, min string) bool {
	a, ok := parseVersion(v)
	b, ok2 := parseVersion(min)
	if !ok || !ok2 {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return a[i] > b[i]
		}
	}
	return true
}

func bearer(header string) (string, bool) {
	scheme, token, ok := strings.Cut(header, " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") {
		return "", false
	}
	token = strings.TrimSpace(token)
	return token, token != ""
}
