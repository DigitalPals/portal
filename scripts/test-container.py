#!/usr/bin/env python3
"""Exercise the actual Portal image, using a disposable lease on managed hosts.

The test requires no Tailscale account. It covers the application boundary:
no password sign-up, local-only owner passkey setup links, nonroot diagnostics,
runtime storage and durable owner setup state across container restart. Networking/enrollment is covered
by the deployment tests and separately needs a real tailnet acceptance test.

Next to that it runs Portal as the installer does, with the terminals in a container of their own, and
replaces, kills and restarts these containers while a terminal is open on a real SSH server.
"""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import uuid

from terminal import Terminal, request, sign_in_sql

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "deploy"))
from portal_installer import RUN_DIR, RUN_VOLUME  # noqa: E402

ORIGIN = "http://portal.localhost:8080"
# Plays Tailscale, whose network the other two use, and a host to connect to.
HOST = """FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends openssh-server sqlite3 && rm -rf /var/lib/apt/lists/* \\
  && useradd --create-home --shell /bin/sh john && mkdir -p /run/sshd /home/john/.ssh \\
  && ssh-keygen -q -t ed25519 -N "" -f /key && cp /key.pub /home/john/.ssh/authorized_keys && chown -R john /home/john/.ssh
CMD ["/usr/sbin/sshd", "-D", "-e", "-p", "2222"]
"""


def run(argv, *, data=None, check=True, timeout=180):
    result = subprocess.run(argv, input=data, text=True, capture_output=True, timeout=timeout)
    if check and result.returncode:
        raise RuntimeError(f"{argv[0]} operation failed: {result.stderr[-2000:]}")
    return result


def add_terminals(compose, folder):
    """`sessions` and `web` are what the installer makes of `sessions` and `portal`."""
    (folder / "host").mkdir()
    (folder / "host" / "Dockerfile").write_text(HOST)
    portal = compose["services"]["portal"]
    beside = {**{key: portal[key] for key in ("image", "pull_policy", "init", "user", "read_only", "cap_drop", "security_opt", "stop_grace_period")},
              "network_mode": "service:host", "depends_on": {"host": {"condition": "service_started"}}, "tmpfs": portal["tmpfs"][1:],
              "volumes": ["kept:/var/lib/portal", {"type": "volume", "source": "run", "target": RUN_DIR, "volume": {"nocopy": True}}]}
    compose["services"].update({
        "host": {"image": "portal-smoke-host:dev", "build": {"context": str(folder / "host"), "network": "host"}, "init": True,
                 "ports": ["127.0.0.1::8080"], "volumes": ["kept:/kept"]},
        "sessions": {**beside, "command": ["keep"], "environment": {"PORTAL_RUN_DIR": RUN_DIR}},
        "web": {**beside, "command": ["web", "--bind", "0.0.0.0:8080", "--public-url", ORIGIN],
                "environment": {"PORTAL_RUN_DIR": RUN_DIR, "PORTAL_NETWORK_MODE": "sidecar", "PORTAL_KEEPER": "required"}},
    })


def terminals_outlive_portal(find, compose):
    host, sessions, web = find("host"), find("sessions"), find("web")
    address = ("127.0.0.1", int(run(["docker", "port", host, "8080/tcp"]).stdout.rsplit(":", 1)[1]))

    def execute(container, *args, user="10001", check=True):
        return run(["docker", "exec", "--user", user, container, *args], check=check).stdout

    def ready(terminals=True):
        deadline = time.monotonic() + 30
        while True:
            try:
                if request(address, ORIGIN, "GET", "/api/info")["capabilities"]["terminals"] is terminals:
                    return
            except (OSError, ValueError):
                pass
            assert time.monotonic() < deadline, "Portal did not get ready"
            time.sleep(0.1)

    def started(container):
        return run(["docker", "inspect", "--format", "{{.State.StartedAt}}", container]).stdout

    def running():
        return [session["session_id"] for session in request(address, ORIGIN, "GET", "/api/sessions?active=true")["sessions"]]

    def keys():
        return execute(sessions, "ls", RUN_DIR + "/web-identities").split()

    ready()
    execute(host, "sqlite3", "/kept/portal.db", ".timeout 5000", sign_in_sql())
    mount = execute(web, "grep", " " + RUN_DIR + " ", "/proc/mounts").split()
    assert mount[0] == "tmpfs" and {"nosuid", "nodev", "noexec", "mode=700", "uid=10001"} <= set(mount[3].split(",")), mount
    # They see each other's files and nothing of each other's processes.
    assert execute(web, "readlink", "/proc/self/ns/pid") != execute(sessions, "readlink", "/proc/self/ns/pid")

    session = {"session_id": str(uuid.uuid4()), "target_host": "127.0.0.1", "target_port": 2222, "target_user": "john"}
    terminal = Terminal(address, ORIGIN).start(session, private_key=execute(host, "cat", "/key", user="0"))
    terminal.send("MINE=still-here; echo $((40 + 2))-open\n")
    terminal.until(rb"42-open")
    before = started(sessions)

    # As the installer updates it.
    definition = json.loads(Path(compose[-1]).read_text())
    definition["services"]["web"]["environment"]["PORTAL_MAX_LOG_BYTES"] = "1000000"
    with tempfile.TemporaryDirectory() as folder:
        changed = Path(folder) / "compose.json"
        changed.write_text(json.dumps(definition))
        run([*compose[:-1], str(changed), "up", "--detach", "--no-build", "--pull", "never", "--no-deps", "--force-recreate", "web"])
    terminal.assert_dropped()
    assert find("web") != web and find("sessions") == sessions and started(sessions) == before
    web = find("web")
    ready()

    def return_to_it(word):
        assert running() == [session["session_id"]]
        terminal = Terminal(address, ORIGIN).start(session, attach_only=True)
        terminal.send("echo $MINE-" + word + "\n")
        terminal.until(rb"still-here-" + word.encode())
        return terminal

    terminal = return_to_it("updated")
    # The key is gone, so this has to go over the connection that `ssh` has in the other container.
    assert keys() == []
    terminal.send({"type": "upload_file", "request_id": str(uuid.uuid4()), "filename": "paste.png", "contents_base64": "cG5n"})
    path = terminal.answer("upload_file_result")["path"]
    assert execute(host, "cat", path, user="0") == "png"

    # A crash.
    run(["docker", "kill", "--signal", "KILL", web])
    terminal.assert_dropped()
    run(["docker", "start", web])
    ready()
    terminal = return_to_it("crashed")
    doctor = json.loads(execute(web, "portal", "doctor", "--json"))
    assert doctor["active_sessions"] == 1, doctor
    # The installer counts them where they are.
    assert len(json.loads(execute(sessions, "portal", "list", "--active", "--format", "v1"))["sessions"]) == 1

    # Ending one from here reaches a process that has another number here.
    ended = request(address, ORIGIN, "DELETE", "/api/sessions/" + session["session_id"])
    assert ended["process_signaled"] is True, ended
    assert terminal.answer("closed") and running() == []

    # The container of the terminals restarts: they end, and Portal finds it again by itself.
    session["session_id"] = str(uuid.uuid4())
    terminal = Terminal(address, ORIGIN).start(session, private_key=execute(host, "cat", "/key", user="0"))
    terminal.send("echo $((40 + 2))-again\n")
    terminal.until(rb"42-again")
    began = time.monotonic()
    run(["docker", "stop", "-t", "20", sessions])
    assert time.monotonic() - began < 10, "`portal keep` was killed instead of stopping by itself"
    assert terminal.answer("closed") and running() == []
    ready(terminals=False)
    failing = [check["message"] for check in json.loads(execute(web, "portal", "doctor", "--json", check=False))["checks"] if not check["ok"]]
    assert len(failing) == 1 and "portal keep" in failing[0], failing
    run(["docker", "start", sessions])
    ready()
    session["session_id"] = str(uuid.uuid4())
    Terminal(address, ORIGIN).start(session, private_key=execute(host, "cat", "/key", user="0")).until(rb"\$")
    print("Terminals passed: they outlive an update and a crash of Portal, with uploads, and end with their own container")


def main():
    args = [arg for arg in sys.argv[1:] if arg != "--build"]
    image = args[0] if args else "portal:dev"
    build = "--build" in sys.argv[1:]
    helper = shutil.which("agent-resource")
    lease = os.environ.get("AGENT_RESOURCE_LEASE")
    if helper and not lease:
        return subprocess.call([
            helper, "run", "--task", "Portal container bootstrap and restart test",
            "--ttl", "2h", "--disposable-data", "--", sys.executable, __file__,
            image, *(["--build"] if build else []),
        ])
    if not helper and os.environ.get("GITHUB_ACTIONS") != "true":
        raise RuntimeError("Run this test through agent-resource, or on a disposable GitHub Actions runner")

    project = "portal-smoke-" + uuid.uuid4().hex[:12]
    compose = {
        "name": project,
        "services": {"portal": {
            "image": image, "pull_policy": "never", "init": True,
            "user": "10001:10001", "read_only": True,
            "cap_drop": ["ALL"], "security_opt": ["no-new-privileges:true"],
            "environment": {
                "PORTAL_REQUIRE_BOOTSTRAP": "true",
                "PORTAL_NETWORK_MODE": "sidecar",
                "PORTAL_RUN_DIR": "/run/portal",
            },
            "volumes": ["data:/var/lib/portal"],
            "tmpfs": [
                "/run/portal:rw,nosuid,nodev,noexec,uid=10001,gid=10001,mode=0700,size=64m",
                "/tmp:rw,nosuid,nodev,mode=1777,size=64m",
            ],
            "stop_grace_period": "20s",
        }},
        "volumes": {"data": {}, "kept": {}, "run": RUN_VOLUME},
    }
    if build:
        compose["services"]["portal"]["build"] = {
            "context": str(ROOT), "dockerfile": "deploy/Dockerfile",
        }
    with tempfile.TemporaryDirectory(prefix="portal-smoke-") as directory:
        add_terminals(compose, Path(directory))
        config = Path(directory) / "compose.json"
        config.write_text(json.dumps(compose))
        if helper:
            result = run([helper, "compose-up", "-f", str(config)], timeout=1800)
            project = result.stdout.strip().splitlines()[-1]
        else:
            run(["docker", "compose", "-f", str(config), "up", "-d"])
        container = None

        def find(service):
            ids = run([
                "docker", "ps", "-aq", "--filter", "label=com.docker.compose.project=" + project,
                "--filter", "label=com.docker.compose.service=" + service,
            ]).stdout.split()
            assert len(ids) == 1, "Expected exactly the owned fixture"
            return ids[0]

        try:
            container = find("portal")

            def execute(*args, data=None, check=True):
                return run(["docker", "exec", "-i", container, *args], data=data, check=check)

            def ready():
                deadline = time.monotonic() + 30
                while time.monotonic() < deadline:
                    result = execute("curl", "-fsS", "http://127.0.0.1:8080/api/info", check=False)
                    if result.returncode == 0:
                        info = json.loads(result.stdout)
                        assert info["api_version"] == 2
                        assert info["capabilities"]["web_client"], "The image has no web client"
                        return
                    time.sleep(0.2)
                raise AssertionError("Portal did not become ready")

            ready()
            assert execute("id", "-u").stdout.strip() == "10001"
            def post(path, body):
                return execute(
                    "curl", "-sS", "-o", "/dev/null", "-w", "%{http_code}",
                    "-H", "Content-Type: application/json", "--data-binary", "@-",
                    "http://127.0.0.1:8080" + path, data=json.dumps(body),
                ).stdout

            password = {"username": "smoke-owner", "password": "unique-smoke-password"}
            for path in ("/auth/register", "/auth/login"):
                assert post(path, password) in {"404", "405"}, "Portal must not offer password sign-up or sign-in"
            assert post("/webauthn/setup/info", {"token": "guessed-token"}) == "400"
            first = json.loads(execute("portal", "owner-setup", "--json", "--username", "smoke-owner").stdout)
            assert first["mode"] == "setup" and first["username"] == "smoke-owner" and len(first["token"]) == 43
            latest = json.loads(execute("portal", "owner-setup", "--json", "--username", "smoke-owner").stdout)
            assert post("/webauthn/setup/info", {"token": first["token"]}) == "400", "A new link replaces the old one"
            assert post("/webauthn/setup/info", {"token": latest["token"]}) == "200"
            # Until the passkey exists, doctor reports exactly that and nothing else.
            doctor = json.loads(execute("portal", "doctor", "--json", check=False).stdout)
            assert doctor["owner_exists"] is False and doctor["owner_ready"] is False
            failing = [check["name"] for check in doctor["checks"] if not check["ok"]]
            assert failing == ["owner_bootstrap"], failing
            assert doctor["network_mode"] == "sidecar"
            execute("sh", "-c", "umask 077; printf transient > /run/portal/smoke-marker")
            run(["docker", "restart", "--time", "20", container])
            ready()
            assert execute("test", "-e", "/run/portal/smoke-marker", check=False).returncode != 0
            state = json.loads(execute("portal", "bootstrap-status", "--json").stdout)
            assert state == {"owner_exists": False, "owner_ready": False}
            assert post("/webauthn/setup/info", {"token": latest["token"]}) == "200", "Restart must preserve the setup link"
            print("Portal image passed: nonroot, passkey-only owner setup, diagnostics, runtime tmpfs, durable restart")
            if helper:
                # The file that the helper made of it, with its labels.
                config = Path("/var/lib/agent-resources/leases") / lease / "compose.json"
            container = find("web")
            terminals_outlive_portal(find, ["docker", "compose", "-p", project, "-f", str(config)])
        except BaseException:
            if container:
                # Logs can contain terminal output; this fixture has no real users/sessions.
                print(run(["docker", "logs", "--tail", "40", container], check=False).stderr, file=sys.stderr)
            raise
        finally:
            if not helper:
                run(["docker", "compose", "-f", str(config), "down", "--volumes"], check=False)
            # On managed hosts the outer agent-resource run owns teardown, including failure.
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
