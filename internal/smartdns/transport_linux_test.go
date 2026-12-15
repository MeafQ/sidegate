package smartdns

import (
	"fmt"
	"testing"

	dns "golang.org/x/net/dns/dnsmessage"
)

func TestUDPReplyUsesLocalDestination(t *testing.T) {
	s := NewServer(nil, ServerOptions{})
	defer s.Close()
	l, err := s.Listen(loopbackInterface(t), 0, false)
	if err != nil {
		t.Fatal(err)
	}
	// A connected socket rejects a reply from the preferred source 127.0.0.1.
	c := connect(t, "udp4", fmt.Sprintf("127.0.0.2:%d", l.Port()))
	wire := pack(t, request("use-application-dns.net", dns.TypeA))
	checkNegative(t, unpack(t, roundTrip(t, c, wire)), dns.RCodeNameError)
}
