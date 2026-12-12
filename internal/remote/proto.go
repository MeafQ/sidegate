// Package remote is the gateway's end of remote access: it holds one WebSocket to the relay, answers
// each browser's Noise handshake, and carries the page's HTTP requests and change events inside the
// encrypted sessions. It knows nothing of the daemon: the daemon is its Host.
//
// A browser's first DATA frame is its handshake, its first byte the pattern:
//
//	0x01 || msg1                    Noise_IK_25519_AESGCM_SHA256, a paired device
//	0x02 || tokenId (8) || msg1     Noise_IKpsk2_25519_AESGCM_SHA256, pairing with a token as the psk
//
// The gateway answers msg2 as a DATA frame of its own. Every later frame is one Noise transport message,
// whose plaintext is one of the messages below, its first byte the type:
//
//	0x01 REQ           reqId u32 || flags u8 || payload     client to gateway
//	0x02 REQ_CANCEL    reqId u32                            client to gateway
//	0x03 RESP          reqId u32 || flags u8 || payload     gateway to client
//	0x04 CREDIT        window u32                           client to gateway
//	0x05 EVENTS_SUB    enabled u8                           client to gateway
//	0x06 EVENT         ChangeEvent JSON                     gateway to client
//	0x07 PAIR_CONFIRM  {"name": ...}                        client to gateway, the first after IKpsk2
//	0x08 PAIR_OK       {"deviceId": ..., "version": ...}    gateway to client
//	0x09 HELLO         {}                                   client to gateway, the first after IK
//	0x0A HELLO_OK      {"deviceId": ..., "version": ...}    gateway to client
//
// A REQ or RESP chunk's flags say first (bit 0) and last (bit 1). A first chunk's payload is
// u16 headerLen || header JSON || body bytes, and a later one's is body bytes. A request's header is
// {method, path, headers}, a response's {status, headers}. Each RESP and EVENT spends one credit: the
// gateway starts a confirmed session with InitialCredit and sends nothing more until CREDIT grants it.
package remote

import (
	"encoding/binary"
	"errors"
)

// Handshake patterns, a client's first byte.
const (
	HandshakeIK   byte = 0x01
	HandshakePair byte = 0x02
)

// Message types inside a session.
const (
	MsgReq         byte = 0x01
	MsgReqCancel   byte = 0x02
	MsgResp        byte = 0x03
	MsgCredit      byte = 0x04
	MsgEventsSub   byte = 0x05
	MsgEvent       byte = 0x06
	MsgPairConfirm byte = 0x07
	MsgPairOK      byte = 0x08
	MsgHello       byte = 0x09
	MsgHelloOK     byte = 0x0A
)

// Chunk flags.
const (
	FlagFirst byte = 1 << 0
	FlagLast  byte = 1 << 1
)

const (
	// MaxChunk is the most body bytes one REQ or RESP carries, so a chunk with its header, sealed, stays
	// a Noise message under relay.MaxFrame.
	MaxChunk = 60000
	// MaxHead is the most a chunk's header JSON may take.
	MaxHead = 4096
	// MaxRequestBody bounds one request's body.
	MaxRequestBody = 4 << 20
	// MaxInFlight bounds one session's requests not yet answered.
	MaxInFlight = 16
	// InitialCredit is what a session may receive before its first CREDIT; MaxCredit caps what it holds,
	// below the 64 frames the relay queues toward one client, so a client granting more never has the
	// gateway burst past that queue.
	InitialCredit = 32
	MaxCredit     = 48
	// TokenIDSize is a pairing token's id, which a pairing handshake names it by.
	TokenIDSize = 8
)

// Prologue binds each handshake to the gateway it reaches, on both sides.
func Prologue(gatewayID string) []byte { return []byte("sidegate-remote/1 " + gatewayID) }

// ReqHead is a request's header.
type ReqHead struct {
	Method  string            `json:"method"`
	Path    string            `json:"path"`
	Headers map[string]string `json:"headers"`
}

// RespHead is a response's header.
type RespHead struct {
	Status  int               `json:"status"`
	Headers map[string]string `json:"headers"`
}

// Hello is PAIR_OK's and HELLO_OK's body.
type Hello struct {
	DeviceID string `json:"deviceId"`
	Version  string `json:"version"`
}

// PairConfirm is PAIR_CONFIRM's body.
type PairConfirm struct {
	Name string `json:"name"`
}

var errFrame = errors.New("remote: malformed message")

// Chunk builds a REQ or RESP message. head goes only on a first chunk.
func Chunk(kind byte, reqID uint32, flags byte, head, body []byte) []byte {
	out := make([]byte, 0, 6+2+len(head)+len(body))
	out = append(out, kind)
	out = binary.BigEndian.AppendUint32(out, reqID)
	out = append(out, flags)
	if flags&FlagFirst != 0 {
		out = binary.BigEndian.AppendUint16(out, uint16(len(head)))
		out = append(out, head...)
	}
	return append(out, body...)
}

// ParseChunk reads a REQ or RESP message's id, flags, header (on a first chunk) and body.
func ParseChunk(msg []byte) (reqID uint32, flags byte, head, body []byte, err error) {
	if len(msg) < 6 {
		return 0, 0, nil, nil, errFrame
	}
	reqID, flags, rest := binary.BigEndian.Uint32(msg[1:5]), msg[5], msg[6:]
	if flags&FlagFirst != 0 {
		if len(rest) < 2 {
			return 0, 0, nil, nil, errFrame
		}
		n := int(binary.BigEndian.Uint16(rest))
		if n > MaxHead || len(rest) < 2+n {
			return 0, 0, nil, nil, errFrame
		}
		head, rest = rest[2:2+n], rest[2+n:]
	}
	return reqID, flags, head, rest, nil
}

// U32 builds a REQ_CANCEL or CREDIT message.
func U32(kind byte, n uint32) []byte {
	return binary.BigEndian.AppendUint32([]byte{kind}, n)
}

// ParseU32 reads a REQ_CANCEL's or CREDIT's number.
func ParseU32(msg []byte) (uint32, error) {
	if len(msg) != 5 {
		return 0, errFrame
	}
	return binary.BigEndian.Uint32(msg[1:]), nil
}

// EventsSub builds EVENTS_SUB.
func EventsSub(on bool) []byte {
	if on {
		return []byte{MsgEventsSub, 1}
	}
	return []byte{MsgEventsSub, 0}
}
