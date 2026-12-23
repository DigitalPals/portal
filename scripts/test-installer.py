#!/usr/bin/env python3
"""Install Portal for real, as a person would, up to the link of Tailscale.

It installs into /opt/portal of the machine it runs on, so it needs a disposable GitHub
Actions runner. Nobody opens the link, so nothing joins a tailnet. In between it opens a
terminal in the installed Portal, like the browser does: that needs everything to fit,
from the container's account to ssh.
"""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import socket
import sqlite3
import struct
import subprocess
import sys
import tempfile
import time
import uuid

ROOT = Path(__file__).resolve().parents[1]
INSTALLER = [sys.executable, "-I", "-u", str(ROOT / "deploy/portal_installer.py"), "--yes"]
LINK = re.compile(r"https://login\.tailscale\.com/\S+")
SSH_PORT = 22022


def installer(*args, check=True):
    result = subprocess.run([*INSTALLER, *args], text=True, capture_output=True, timeout=300)
    if check and result.returncode:
        raise RuntimeError(f"{args[0]} failed:\n{result.stdout[-2000:]}\n{result.stderr[-4000:]}")
    return LINK.sub("<link>", result.stdout + result.stderr), result.returncode


def docker(*args):
    return subprocess.run(["docker", *args], check=True, text=True, capture_output=True, timeout=60).stdout.split()


def install_until_link(*args):
    """The installer waits for a person to open the link. Stop it there with Ctrl+C."""
    process = subprocess.Popen([*INSTALLER, "install", *args], text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    signal.signal(signal.SIGALRM, lambda *_: process.kill())
    signal.alarm(420)
    said = ""
    for line in process.stdout:
        said += line
        if LINK.search(line):
            process.send_signal(signal.SIGINT)
    process.wait()
    signal.alarm(0)
    assert LINK.search(said), "No link of Tailscale:\n" + said
    assert "Run the same command again" in said, said
    return LINK.sub("<link>", said)


def terminal(database, target):
    """Runs in the network of the container: open a terminal and return what it shows."""
    digest = lambda text: hashlib.sha256(text.encode()).hexdigest()
    with sqlite3.connect(database, timeout=5) as db:
        db.execute("INSERT INTO users (id, username, created_at) VALUES ('test', 'test', '')")
        db.execute("INSERT INTO web_sessions (token_hash, key_hash, user_id, created_at, last_seen_at, expires_at, user_agent) VALUES (?, ?, 'test', '', '', '2999-01-01T00:00:00Z', '')", (digest("cookie"), digest("key")))
    connection = socket.create_connection(("127.0.0.1", 8080))
    connection.settimeout(20)
    connection.sendall("\r\n".join([
        "GET /api/sessions/terminal HTTP/1.1", "Host: portal", "Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: " + base64.b64encode(os.urandom(16)).decode(), "Cookie: portal_web=cookie", "Origin: http://127.0.0.1:8080",
        "Sec-WebSocket-Protocol: portal, key", "", ""]).encode())
    stream = connection.makefile("rb")
    status = stream.readline()
    assert b" 101 " in status, status
    while stream.readline() != b"\r\n":
        pass

    def send(message):
        body, mask = json.dumps(message).encode(), os.urandom(4)
        length = bytes([0x80 | len(body)]) if len(body) < 126 else b"\xfe" + struct.pack(">H", len(body))
        connection.sendall(b"\x81" + length + mask + bytes(byte ^ mask[at % 4] for at, byte in enumerate(body)))

    send({"session_id": str(uuid.uuid4()), "target_host": target, "target_port": SSH_PORT, "target_user": "nobody", "cols": 80, "rows": 24})
    shown = b""
    while not re.search(rb"assword:|denied|not available", shown):
        first, second = stream.read(2)
        length = second & 127
        if length == 126:
            length = struct.unpack(">H", stream.read(2))[0]
        elif length == 127:
            length = struct.unpack(">Q", stream.read(8))[0]
        body = stream.read(length)
        if first & 15 == 2:
            shown += body
        elif first & 15 == 1:
            message = json.loads(body)
            if message["type"] == "host_key_verification":
                send({"type": "host_key_response", "accepted": True})
            elif message["type"] in {"error", "closed"}:
                raise RuntimeError(f"{message}: {shown!r}")
        elif first & 15 == 8:
            break
    print(shown.decode("utf-8", "replace").strip())


def main():
    if os.environ.get("GITHUB_ACTIONS") != "true" or os.geteuid() != 0:
        raise RuntimeError("This installs into /opt/portal: run it as root on a disposable GitHub Actions runner")
    image = sys.argv[1]
    # Anybody may write to it on GitHub's machines, and the installer refuses such a place.
    os.chown("/opt", 0, 0)
    os.chmod("/opt", 0o755)
    said = install_until_link("--image", image, "--name", "portal-ci-test")
    assert "Installing Portal" in said, said
    print("Installed, and it asks for the login to Tailscale")

    status, code = installer("status", check=False)
    assert code == 1 and "Version: " + image.rsplit(":", 1)[1] in status, status
    folder = next(path for path in Path("/opt/portal").iterdir() if (path / "deployment.json").is_file())
    project = "portal-" + folder.name
    container = docker("ps", "--quiet", "--filter", "label=com.docker.compose.project=" + project, "--filter", "label=com.docker.compose.service=portal")
    assert len(container) == 1, container
    assert not docker("port", container[0]), "Portal must not publish a port"
    gateway = docker("network", "inspect", "--format", "{{(index .IPAM.Config 0).Gateway}}", project + "_default")[0]
    process = docker("inspect", "--format", "{{.State.Pid}}", container[0])[0]
    with tempfile.TemporaryDirectory() as temporary:
        key = Path(temporary) / "host"
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(key)], check=True)
        Path("/run/sshd").mkdir(exist_ok=True)
        sshd = subprocess.Popen(["/usr/sbin/sshd", "-D", "-f", "/dev/null", "-p", str(SSH_PORT), "-h", str(key), "-o", "PasswordAuthentication=yes", "-o", "PidFile=none"])
        try:
            time.sleep(1)
            shown = subprocess.run(["nsenter", "--target", process, "--net", sys.executable, "-I", __file__, "--terminal", str(folder / "data/portal.db"), gateway],
                                   text=True, capture_output=True, timeout=60)
        finally:
            sshd.terminate()
            sshd.wait()
    assert shown.returncode == 0 and re.search("assword:|denied", shown.stdout) and "not available" not in shown.stdout, shown.stdout + shown.stderr
    print("A terminal opens")

    assert "already" in install_until_link(), "A second install must go on with the first"
    assert [path for path in Path("/opt/portal").iterdir() if (path / "deployment.json").is_file()] == [folder]
    backup = Path(re.search(r"Backup: (\S+)", installer("backup")[0])[1])
    assert backup.stat().st_size and backup.stat().st_mode & 0o777 == 0o600
    installer("uninstall")
    assert (folder / "data/portal.db").is_file() and not docker("ps", "--all", "--quiet", "--filter", "label=com.docker.compose.project=" + project)
    installer("uninstall", "--delete-data")
    assert not folder.exists()
    print("Real installation passed: link, status, terminal, second run, backup, uninstall with and without data")


if __name__ == "__main__":
    if sys.argv[1:2] == ["--terminal"]:
        terminal(*sys.argv[2:4])
    else:
        main()
