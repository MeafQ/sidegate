#!/usr/bin/env bash
# Compare Xray's default UDP sessions with XRAY_CONE_DISABLED=true on the pinned core.
# Run from the Mac. Redirect stdout to save the Markdown report.
source "$(dirname "$0")/lib.sh"
source "$LAB_DIR/../deploy/xray.pin"
acquire_vm_lock
vm_running || { echo "VM $VM is not running. Run lab/up.sh first." >&2; exit 1; }

echo "# Xray UDP sessions in the lab, $(date '+%F %T %Z')"
echo
run_source
echo "Produced by \`lab/verify-udp-cone.sh\` on $(sysctl -n machdep.cpu.brand_string), Lima $(limactl --version | awk '{print $3}') vz VM with $(vm nproc) vCPUs."
echo "Guest: $(vm uname -mr), $(vm_root iptables --version), Xray $XRAY_VERSION."
echo
echo 'Only the gateway changes mode. Each row uses one client socket and shows the source ports seen by the receivers.'
echo 'PASS means the result matches the baseline, including the rule bypass and misdelivery in default mode.'
echo
echo '```'
rc=0

# PID 1 in this private PID namespace holds the gateway network. Exiting tears down
# all three anonymous networks, the veth pairs and any remaining Xray children.
vm_root unshare --net --pid --fork --kill-child --mount-proc bash -seu -- "$XRAY_SHA256" <<'GUEST' || rc=$?
[ "$(uname -m)" = aarch64 ] || { echo "Need an ARM64 Linux guest." >&2; exit 1; }
echo "$1  /usr/local/bin/xray" | sha256sum -c --quiet
ip link set lo up
ip link add lan type veth peer name client
ip addr add 192.0.2.1/24 dev lan
ip link set lan up

# Use the lab web range. Xray's VLESS server filters documentation prefixes
# by default. No namespace has an external link.
ip link add wan type veth peer name web
ip addr add 11.0.0.1/24 dev wan
ip link set wan up
ip rule add fwmark 0x169 lookup 100
ip route add local default dev lo table 100
iptables -t mangle -A PREROUTING -i lan -p udp -j TPROXY --on-ip 127.0.0.1 --on-port 12345 --tproxy-mark 0x169

unshare --net bash -euc '
  nsenter -t 1 -n ip link set client netns "$$"
  ip addr add 192.0.2.2/24 dev client
  ip link set client up
  ip route add 11.0.0.0/24 via 192.0.2.1
  export CLIENT_PID=$$
  unshare --net bash -seu
  exit $?
' <<'WEB'
nsenter -t 1 -n ip link set web netns "$$"
ip addr add 11.0.0.10/24 dev web
ip addr add 11.0.0.20/24 dev web
ip link set web up
python3 -u - <<'PY'
import contextlib
import ctypes
import json
import os
import select
import socket
import subprocess
import sys
import tempfile
import time


def udp(address):
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.bind(address)
    return sock


def join(pid):
    with open(f"/proc/{pid}/ns/net") as net:
        if ctypes.CDLL(None).setns(net.fileno(), 0):
            raise RuntimeError("cannot enter network namespace")


# Sockets retain their original namespace when the test joins the gateway.
a, b = "11.0.0.10", "11.0.0.20"
receivers = [udp((ip, port)) for ip in (a, b) for port in (8443, 53, 443, 9555)]
join(os.environ["CLIENT_PID"])
reused, fresh, udp53, udp443 = [udp(("192.0.2.2", port)) for port in range(30001, 30005)]
join(1)

tproxy = {
    "tag": "lan", "listen": "127.0.0.1", "port": 12345, "protocol": "tunnel",
    "settings": {"network": "udp", "followRedirect": True},
    "streamSettings": {"sockopt": {"tproxy": "tproxy"}},
}
direct = {"tag": "direct", "protocol": "freedom"}
rule_case = {
    "inbounds": [tproxy],
    "outbounds": [direct, {"tag": "block", "protocol": "blackhole"}],
    "routing": {"rules": [{"ip": [b + "/32"], "port": "8443", "outboundTag": "block"}]},
}
user = "964f316d-4601-4eb8-9471-55164a003d8f"
exit_server = {
    "inbounds": [{
        "listen": "127.0.0.1", "port": 14444, "protocol": "vless",
        "settings": {"clients": [{"id": user}], "decryption": "none"},
    }],
    "outbounds": [direct],
}
vless_case = {
    "inbounds": [tproxy],
    "outbounds": [{
        "tag": "exit", "protocol": "vless",
        "settings": {"vnext": [{"address": "127.0.0.1", "port": 14444,
                                "users": [{"id": user, "encryption": "none"}]}]},
    }],
}


@contextlib.contextmanager
def xray(config, disabled=False):
    env = {"XRAY_CONE_DISABLED": "true"} if disabled else {}
    with tempfile.TemporaryFile() as log:
        proc = subprocess.Popen(["/usr/local/bin/xray", "run", "-format", "json", "-c", "stdin:"],
                                stdin=subprocess.PIPE, stdout=log, stderr=subprocess.STDOUT, env=env)
        try:
            proc.stdin.write(json.dumps({"log": {"loglevel": "warning"}, **config}).encode())
            proc.stdin.close()
            inbound = config["inbounds"][0]
            flags = "-Hlnt" if inbound["protocol"] == "vless" else "-Hlnu"
            deadline = time.monotonic() + 3
            while not subprocess.check_output(["ss", flags, f"sport = :{inbound['port']}"]):
                if proc.poll() is not None or time.monotonic() > deadline:
                    raise RuntimeError("Xray failed to listen")
                time.sleep(.02)
            yield log
            if proc.poll() is not None:
                raise RuntimeError("Xray stopped during the test")
        except Exception:
            log.seek(0)
            print(log.read().decode(), file=sys.stderr)
            raise
        finally:
            proc.kill()
            proc.wait()


def endpoint(address):
    ip, port = address
    return f"{'A' if ip == a else 'B'}:{port}"


def probe(log, sender, target):
    client, port = sender.getsockname()
    payload = f"{port} {target} {time.monotonic_ns()}".encode()
    sender.sendto(payload, target)
    ready, _, _ = select.select(receivers, [], [], 1)
    if not ready:
        # Require positive evidence of the blackhole decision for this source
        # and destination. A lost datagram alone must never pass the control.
        decision = f"from {client}:{port} accepted udp:{target[0]}:{target[1]} [lan -> block]"
        if decision.encode() in os.pread(log.fileno(), os.fstat(log.fileno()).st_size, 0):
            return "blackhole", None
        return "no arrival", None
    data, source = ready[0].recvfrom(1024)
    if len(ready) != 1 or data != payload or source[0] != "11.0.0.1":
        raise RuntimeError(f"unexpected datagram {data!r} from {source}")
    return endpoint(ready[0].getsockname()), source[1]


def check(log, sender, targets, expected, expected_ports=None):
    results = [probe(log, sender, target) for target in targets]
    arrivals, ports = zip(*results)
    path = ", ".join(f"{endpoint(target)} -> {arrival}" for target, arrival in zip(targets, arrivals))
    mapping = None
    if len(ports) == 2 and None not in ports:
        mapping = "different" if ports[0] != ports[1] else "same"
        path += f"  source ports {ports[0]}, {ports[1]} ({mapping})"
    ok = arrivals == expected and mapping == expected_ports
    verdict = "PASS" if ok else "FAIL"
    print(f"{verdict} client :{sender.getsockname()[1]}  {path}")
    if not ok:
        failures.append(path)
        detail = f" with {expected_ports} source ports" if expected_ports else ""
        print(f"     expected {', '.join(expected)}{detail}")


failures = []
modes = [(False, "default (XRAY_CONE_DISABLED unset)"), (True, "XRAY_CONE_DISABLED=true")]
print(f"A = {a}, B = {b}. Receivers see UDP from 11.0.0.1.")
print("--- Case 1: B:8443 routes to blackhole, fresh socket on :30002")
for disabled, mode in modes:
    print(mode)
    with xray(rule_case, disabled) as log:
        check(log, reused, [(a, 8443), (b, 8443)],
              ("A:8443", "blackhole" if disabled else "B:8443"), None if disabled else "same")
        check(log, fresh, [(b, 8443)], ("blackhole",))

print("--- Case 2: one plain non-Vision VLESS exit, no routing rules")
# On the pinned core, starting on 53 or 443 skips XUDP's per-packet destination.
with xray(exit_server):
    for disabled, mode in modes:
        print(mode)
        with xray(vless_case, disabled) as log:
            ports = "different" if disabled else "same"
            check(log, udp53, [(a, 53), (b, 53)], ("A:53", "B:53" if disabled else "A:53"), ports)
            check(log, udp443, [(a, 443), (b, 9555)], ("A:443", "B:9555" if disabled else "A:443"), ports)
            if select.select(receivers, [], [], .1)[0]:
                raise RuntimeError("unexpected extra VLESS datagram")

if failures:
    sys.exit(f"{len(failures)} UDP checks failed")
PY
WEB
GUEST
echo '```'
exit "$rc"
