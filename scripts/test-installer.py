#!/usr/bin/env python3
"""Install Portal for real, as a person would, up to the link of Tailscale.

It installs into /opt/portal of the machine it runs on, so it needs a disposable GitHub
Actions runner. Nobody opens the link, so nothing joins a tailnet. In between it opens a
terminal in the installed Portal, like the browser does: that needs everything to fit,
from the container's account to ssh. The terminal has to stay open during an update.
"""
import contextlib
import json
import os
from pathlib import Path
import re
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parent))
from terminal import Terminal, request, sign_in_sql  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
INSTALLER = [sys.executable, "-I", "-u", str(ROOT / "deploy/portal_installer.py"), "--yes"]
LINK = re.compile(r"https://login\.tailscale\.com/\S+")
SSH_PORT = 22022
PORTAL = (("127.0.0.1", 8080), "http://127.0.0.1:8080")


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
    """Runs in the network of the container: open a terminal, and leave it at the question of ssh."""
    with contextlib.closing(sqlite3.connect(database, timeout=5)) as db:
        db.executescript(sign_in_sql())
    session = {"session_id": str(uuid.uuid4()), "target_host": target, "target_port": SSH_PORT, "target_user": "nobody"}
    shown = Terminal(*PORTAL).start(session).until(rb"assword:|denied|not available")
    print(shown.decode("utf-8", "replace").strip())


def sessions():
    """Runs in the network of the container too."""
    print(len(request(*PORTAL, "GET", "/api/sessions?active=true")["sessions"]))


def later(image):
    """The same program in an image that says it is one version further."""
    name, version = image.rsplit(":", 1)
    major, minor, patch = version.split("-")[0].split(".")
    after = ".".join([major, minor, str(int(patch) + 1)])
    script = "#!/bin/sh\\nif [ \"$1\" = version ]; then portal-program \"$@\" | sed s/" + version + "/" + after + "/; else exec portal-program \"$@\"; fi\\n"
    dockerfile = "\n".join(["FROM " + image, "USER root", "RUN mv /usr/local/bin/portal /usr/local/bin/portal-program && printf '" + script + "' > /usr/local/bin/portal && chmod 755 /usr/local/bin/portal",
                            "USER 10001:10001", "LABEL org.opencontainers.image.version=" + after, ""])
    subprocess.run(["docker", "build", "--quiet", "--tag", name + ":" + after, "-"], input=dockerfile, text=True, check=True, capture_output=True, timeout=120)
    return name + ":" + after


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

    def container(service):
        found = docker("ps", "--quiet", "--no-trunc", "--filter", "label=com.docker.compose.project=" + project, "--filter", "label=com.docker.compose.service=" + service)
        assert len(found) == 1, (service, found)
        return found[0]

    def inside(*args):
        """Run this script where Portal listens."""
        process = docker("inspect", "--format", "{{.State.Pid}}", container("portal"))[0]
        return subprocess.run(["nsenter", "--target", process, "--net", sys.executable, "-I", __file__, *args], text=True, capture_output=True, timeout=60)

    for service in ("portal", "sessions", "tailscale"):
        assert not docker("port", container(service)), "Nothing may publish a port"
    gateway = docker("network", "inspect", "--format", "{{(index .IPAM.Config 0).Gateway}}", project + "_default")[0]
    with tempfile.TemporaryDirectory() as temporary:
        key = Path(temporary) / "host"
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(key)], check=True)
        Path("/run/sshd").mkdir(exist_ok=True)
        sshd = subprocess.Popen(["/usr/sbin/sshd", "-D", "-f", "/dev/null", "-p", str(SSH_PORT), "-h", str(key), "-o", "PasswordAuthentication=yes", "-o", "PidFile=none"])
        try:
            time.sleep(1)
            shown = inside("--terminal", str(folder / "data/portal.db"), gateway)
            assert shown.returncode == 0 and re.search("assword:|denied", shown.stdout) and "not available" not in shown.stdout, shown.stdout + shown.stderr
            print("A terminal opens")

            before, target = {service: container(service) for service in ("portal", "sessions", "tailscale")}, later(image)
            said = installer("update", "--image", target)[0]
            assert "Portal is now " + target.rsplit(":", 1)[1] in said and "1 terminal stays open" in said, said
            assert {service for service in before if container(service) != before[service]} == {"portal"}, "Only Portal itself is replaced"
            still = inside("--sessions")
            assert still.stdout.strip() == "1", still.stdout + still.stderr
            print("It stays open during an update")
        finally:
            sshd.terminate()
            sshd.wait()

    assert "already" in install_until_link(), "A second install must go on with the first"
    assert [path for path in Path("/opt/portal").iterdir() if (path / "deployment.json").is_file()] == [folder]
    backup = Path(re.search(r"Backup: (\S+)", installer("backup")[0])[1])
    assert backup.stat().st_size and backup.stat().st_mode & 0o777 == 0o600
    installer("uninstall")
    assert (folder / "data/portal.db").is_file() and not docker("ps", "--all", "--quiet", "--filter", "label=com.docker.compose.project=" + project)
    assert not docker("volume", "ls", "--quiet", "--filter", "name=" + project), "The volume for sockets and keys stays behind"
    installer("uninstall", "--delete-data")
    assert not folder.exists()
    print("Real installation passed: link, status, terminal, update, second run, backup, uninstall with and without data")


if __name__ == "__main__":
    if sys.argv[1:2] == ["--terminal"]:
        terminal(*sys.argv[2:4])
    elif sys.argv[1:2] == ["--sessions"]:
        sessions()
    else:
        main()
