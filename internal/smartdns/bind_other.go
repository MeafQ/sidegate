//go:build !linux

package smartdns

import "net"

// Test hosts outside Linux have no SO_BINDTODEVICE.
func listenConfig(string) net.ListenConfig { return net.ListenConfig{} }

func packetInfoBuffer() []byte { return nil }

func replyPacketInfo([]byte, int, bool) ([]byte, bool) { return nil, true }
