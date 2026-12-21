#!/usr/bin/env python3
"""Expose the Docker socket in a Docker-enabled WSL distro to another distro.

The socket is placed on /mnt/wsl so all WSL distributions sharing the WSL
utility VM can reach the same Unix socket. Docker Desktop's engine still sees
the request as coming from the proxying distro.
"""
import os
import socket
import socketserver
import threading

SOCKET = os.environ.get("MYBROWSER_DOCKER_PROXY", "/mnt/wsl/mybrowser-docker-proxy.sock")
TARGET = os.environ.get("MYBROWSER_DOCKER_TARGET", "/var/run/docker.sock")


def pipe(source, destination):
    try:
        while True:
            data = source.recv(65536)
            if not data:
                break
            destination.sendall(data)
    except OSError:
        pass
    finally:
        try:
            destination.shutdown(socket.SHUT_WR)
        except OSError:
            pass


class Handler(socketserver.BaseRequestHandler):
    def handle(self):
        upstream = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            upstream.connect(TARGET)
        except OSError:
            upstream.close()
            return
        reader = threading.Thread(target=pipe, args=(upstream, self.request), daemon=True)
        reader.start()
        pipe(self.request, upstream)
        reader.join(timeout=1)
        upstream.close()


class Server(socketserver.ThreadingUnixStreamServer):
    allow_reuse_address = True
    daemon_threads = True


try:
    os.unlink(SOCKET)
except FileNotFoundError:
    pass
with Server(SOCKET, Handler) as server:
    os.chmod(SOCKET, 0o666)
    server.serve_forever()
