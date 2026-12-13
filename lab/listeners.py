"""A desktop and an echo destination on separate links in the lab's peer namespace."""
import base64
import socket
import socketserver
import struct
import threading

lan = "192.168.51.1"
target = ("9.9.9.9", 34567)
socket.setdefaulttimeout(5)


class Echo(socketserver.BaseRequestHandler):
    def handle(self):
        # The traffic came out of the gateway's WAN, across the second link.
        assert self.client_address[0] == "9.9.9.1"
        if isinstance(self.request, tuple):
            data, sock = self.request
            sock.sendto(data, self.client_address)
        else:
            self.request.sendall(self.request.recv(4096))


def exact(sock, n):
    data = sock.makefile("rb").read(n)
    assert len(data) == n, data
    return data


def socks(command, destination):
    sock = socket.create_connection((lan, 1080))
    sock.sendall(b"\x05\x01\x02")
    assert exact(sock, 2) == b"\x05\x02"
    sock.sendall(b"\x01\x04desk\x03lab")
    assert exact(sock, 2) == b"\x01\x00"
    sock.sendall(bytes([5, command, 0]) + destination)
    reply = exact(sock, 10)
    assert reply[:4] == b"\x05\x00\x00\x01", reply
    return sock, (socket.inet_ntoa(reply[4:8]), int.from_bytes(reply[8:], "big"))


def stream(sock):
    with sock:
        sock.sendall(b"desktop")
        sock.shutdown(socket.SHUT_WR)
        assert exact(sock, 7) == b"desktop"


def datagrams(address, header=b""):
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        for data in (b"one", b"two packets"):
            sock.sendto(header + data, address)
            assert sock.recvfrom(4096) == (header + data, address)


for kind in (socketserver.TCPServer, socketserver.UDPServer):
    server = kind(target, Echo)
    threading.Thread(target=server.serve_forever, daemon=True).start()

dest = b"\x01" + socket.inet_aton(target[0]) + struct.pack("!H", target[1])
stream(socks(1, dest)[0])
control, relay = socks(3, b"\x01" + bytes(6))
with control:
    assert relay[0] == lan and relay[1] != 0
    datagrams(relay, bytes(3) + dest)
print("SOCKS5 CONNECT and UDP ASSOCIATE passed")
http = socket.create_connection((lan, 1080))
auth = base64.b64encode(b"desk:lab")
http.sendall(b"CONNECT 9.9.9.9:34567 HTTP/1.1\r\nHost: 9.9.9.9:34567\r\n"
             b"Proxy-Authorization: Basic " + auth + b"\r\n\r\n")
response = http.makefile("rb")
assert response.readline().startswith(b"HTTP/1.1 200 ")
while response.readline() not in (b"\r\n", b""):
    pass
stream(http)
stream(socket.create_connection((lan, 8080)))
datagrams((lan, 8080))
print("HTTP CONNECT and TCP/UDP forwarding passed")
