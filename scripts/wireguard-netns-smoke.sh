#!/usr/bin/env bash
# Real WireGuard kernel tunnel between two Linux namespaces.
# Run inside WSL/Linux as root: bash scripts/wireguard-netns-smoke.sh
set -euo pipefail

A=mb-wg-a
B=mb-wg-b
ROOT=/tmp/mybrowser-wireguard-smoke
WG=/usr/bin/wg

cleanup() {
  ip netns exec "$A" wg-quick down "$ROOT/a/wg0.conf" >/dev/null 2>&1 || true
  ip netns exec "$B" wg-quick down "$ROOT/b/wg0.conf" >/dev/null 2>&1 || true
  ip netns del "$A" >/dev/null 2>&1 || true
  ip netns del "$B" >/dev/null 2>&1 || true
  rm -rf "$ROOT" "/etc/netns/$B"
  pkill -f "$ROOT/udp-echo.py" >/dev/null 2>&1 || true
}
trap cleanup EXIT

ip netns del "$A" >/dev/null 2>&1 || true
ip netns del "$B" >/dev/null 2>&1 || true
rm -rf "$ROOT" && mkdir -p "$ROOT/a" "$ROOT/b" "$ROOT/client"
umask 077

ip netns add "$A"
ip netns add "$B"
ip link add veth-a type veth peer name veth-b
ip link set veth-a netns "$A"
ip link set veth-b netns "$B"
ip netns exec "$A" ip addr add 10.77.0.1/24 dev veth-a
ip netns exec "$A" ip link set veth-a up
ip netns exec "$A" ip link set lo up
ip netns exec "$B" ip addr add 10.77.0.2/24 dev veth-b
ip netns exec "$B" ip link set veth-b up
ip netns exec "$B" ip link set lo up

$WG genkey > "$ROOT/a/key"
$WG pubkey < "$ROOT/a/key" > "$ROOT/a/pub"
$WG genkey > "$ROOT/b/key"
$WG pubkey < "$ROOT/b/key" > "$ROOT/b/pub"
A_PRIVATE=$(cat "$ROOT/a/key")
A_PUBLIC=$(cat "$ROOT/a/pub")
B_PRIVATE=$(cat "$ROOT/b/key")
B_PUBLIC=$(cat "$ROOT/b/pub")

cat > "$ROOT/a/wg0.conf" <<EOF
[Interface]
Address = 10.66.0.1/24
ListenPort = 51820
PrivateKey = $A_PRIVATE
[Peer]
PublicKey = $B_PUBLIC
AllowedIPs = 10.66.0.2/32
EOF
cat > "$ROOT/b/wg0.conf" <<EOF
[Interface]
Address = 10.66.0.2/24
PrivateKey = $B_PRIVATE
[Peer]
PublicKey = $A_PUBLIC
Endpoint = 10.77.0.1:51820
AllowedIPs = 10.66.0.0/24
PersistentKeepalive = 25
EOF

ip netns exec "$A" wg-quick up "$ROOT/a/wg0.conf" >/dev/null
ip netns exec "$B" wg-quick up "$ROOT/b/wg0.conf" >/dev/null
mkdir -p "/etc/netns/$B"
printf 'nameserver 10.66.0.1\n' > "/etc/netns/$B/resolv.conf"

cat > "$ROOT/udp-echo.py" <<'PY'
import select
import socket

sockets = []
for port in (53, 3478, 443):
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.bind(("10.66.0.1", port))
    sockets.append(sock)
while True:
    ready, _, _ = select.select(sockets, [], [], 30)
    for sock in ready:
        data, address = sock.recvfrom(4096)
        sock.sendto(data, address)
PY
ip netns exec "$A" python3 "$ROOT/udp-echo.py" &
echo $! > "$ROOT/udp.pid"
sleep 1

cat > "$ROOT/client/probe.py" <<'PY'
import socket

for port, marker in ((53, b"DNS"), (3478, b"STUN"), (443, b"QUIC")):
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.settimeout(5)
    sock.sendto(marker, ("10.66.0.1", port))
    reply, _ = sock.recvfrom(4096)
    assert reply == marker, (port, reply)
    sock.close()
print("UDP_PATH_PASS DNS/STUN/QUIC")
PY
ip netns exec "$B" python3 "$ROOT/client/probe.py"

ip netns exec "$B" ip route | grep -q '^10.66.0.0/24 dev wg0'
ip netns exec "$B" "$WG" show wg0 | grep -q 'latest handshake'
grep -q 'nameserver 10.66.0.1' "/etc/netns/$B/resolv.conf"
echo "PASS: WireGuard tunnel carries DNS/STUN/QUIC UDP probes through wg0"
echo "--- wg0 (client) ---"
ip netns exec "$B" "$WG" show wg0
