package runtime

import (
	"encoding/json"
	"strings"
	"testing"

	"sidegate/internal/domain"
)

// The core panics on its first dial with an XHTTP post size whose low end is under 1 beside a high end
// set, so the core is told one of at least 1, or none for one with no high end above 0.
func TestAnXHTTPPostSizeRendersAtLeastOne(t *testing.T) {
	for kept, want := range map[string]string{
		`"0-100"`: `"1-100"`, `"-5-100"`: `"1-100"`, `"-3-1"`: `1`, `"0-99999999"`: `"1-4194304"`, `"5-10"`: `"5-10"`, `7`: `7`,
		`-5`: ``, `"-5-0"`: ``, `"-10--1"`: ``,
	} {
		extra := domain.NewCanonical(`{"noSSEHeader":true,"scMaxEachPostBytes":` + kept + `}`)
		hop := vlessHopWith(t, domain.Transport{Kind: domain.XHTTP, Path: "/x", Mode: "packet-up", Extra: extra}, domain.TLS{Enabled: true})
		for core, want := range map[bool]string{true: want, false: kept} {
			stream, err := renderStream(hop, core)
			if err != nil {
				t.Fatal(err)
			}
			settings := stream["xhttpSettings"].(obj)
			got := ""
			if v, ok := settings["scMaxEachPostBytes"]; ok {
				b, _ := json.Marshal(v)
				got = string(b)
			}
			if got != want {
				t.Errorf("%s, core %v: scMaxEachPostBytes %s, want %s", kept, core, got, want)
			}
		}
	}
}

func renderUDPMask(t *testing.T, kind, settings string, core bool) error {
	t.Helper()
	masks := domain.FinalMask{UDP: []domain.Mask{{Type: kind, Settings: domain.NewCanonical(settings)}}}
	_, err := renderStream(vlessHopWith(t, domain.Transport{Kind: domain.XHTTP, Path: "/", FinalMask: masks}, domain.TLS{Enabled: true}), core)
	return err
}

// A udphop port list the core would hold over 65535 ports of, or one past 1-65535, kept before the
// catalogue bounded it, refuses the server for the core rather than reach it.
func TestAUDPHopPortListIsBoundedForTheCore(t *testing.T) {
	for _, ports := range []string{`"` + strings.Repeat("1-65535,", 999) + `1-65535"`, `"1-65535,1"`, `"0"`, `"5-1"`, `0`, `70000`} {
		settings := `{"mode":"perconnremote","remotePorts":` + ports + `}`
		if err := renderUDPMask(t, domain.MaskUDPHop, settings, true); err == nil {
			t.Errorf("%.40s: rendered for the core", ports)
		}
		if err := renderUDPMask(t, domain.MaskUDPHop, settings, false); err != nil {
			t.Errorf("%.40s: %v, want it rendered as kept for any other client", ports, err)
		}
	}
	for _, ports := range []string{`"1-65535"`, `"443,8443-8445"`, `20000`} {
		if err := renderUDPMask(t, domain.MaskUDPHop, `{"remotePorts":`+ports+`}`, true); err != nil {
			t.Errorf("%s: %v", ports, err)
		}
	}
}

// An exp noise packet over maxNoiseRand bytes at its largest, or one the core can't read, refuses the
// server for the core: no bound on one segment would keep the rest of the packet whole.
func TestANoiseExpPacketIsBoundedForTheCore(t *testing.T) {
	for _, packet := range []string{strings.Repeat("<r 65535>", 6000), "<r 4097>", "<n><r 4090>", "<x 1>", ""} {
		for _, kind := range []string{"exp", "EXP"} {
			settings := `{"noise":[{"rand":5},{"packet":"` + packet + `","type":"` + kind + `"}]}`
			if err := renderUDPMask(t, domain.MaskNoise, settings, true); err == nil {
				t.Errorf("%.40s (%s): rendered for the core", packet, kind)
			}
			if err := renderUDPMask(t, domain.MaskNoise, settings, false); err != nil {
				t.Errorf("%.40s (%s): %v, want it rendered as kept for any other client", packet, kind, err)
			}
		}
	}
	for _, settings := range []string{`{"noise":[{"packet":"<r 4096>","type":"exp"}]}`, `{"noise":[{"packet":"<n><r 4088>","type":"exp","delay":"1-9"}]}`,
		`{"noise":[{"packet":null}]}`, `{"noise":[{"rand":"10-99999"}]}`} {
		if err := renderUDPMask(t, domain.MaskNoise, settings, true); err != nil {
			t.Errorf("%s: %v", settings, err)
		}
	}
}
