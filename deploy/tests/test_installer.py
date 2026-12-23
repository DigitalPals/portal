"""Rootless tests: a stateful Engine boundary, never a Docker daemon/container.

The filesystem fixture simulates root UID/chown only. Files, modes, atomic
replacements, journals, locks, tar streams and symlink checks are real.
"""
import base64
import contextlib
import copy
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest import mock

HELPER = Path(__file__).resolve().parents[1] / "portal_installer.py"
spec = importlib.util.spec_from_file_location("portal_installer", HELPER)
d = importlib.util.module_from_spec(spec)
spec.loader.exec_module(d)
ID = "7bdf71ad-a270-440e-8ceb-590652b47293"
OLD = "sha256:" + "1" * 64
NEW = "sha256:" + "2" * 64
NEXT = "ghcr.io/digitalpals/portal:0.7.1"
TOKEN = "T" * 43
FQDN = "portal.example-tail.ts.net"
# Of compose.template.yaml in version 0.7.0.
OLD_LAYOUT = "0ac8613cf199fcc8aaff826b0a0a9c4284b6882aec941e8d08d640d24aeb5746"


def request(action, **kwargs):
    return {"protocol_version": 1, "action": action, "deployment_id": ID, **kwargs}


def image(identity=OLD, version=d.MIN_VERSION, protocols="1"):
    """`protocols` are the versions of `portal keep` that it gets along with; None is an image from before that."""
    labels = {"org.opencontainers.image.version": version, d.LABEL + "deployment-protocol": "1", d.LABEL + "api-version": "2"}
    if protocols:
        labels[d.LABEL + "keeper-protocols"] = protocols
    return {"Id": identity, "Architecture": {"x86_64": "amd64", "aarch64": "arm64"}.get(d.platform.machine(), d.platform.machine()),
            "Os": "linux", "RepoDigests": ["ghcr.io/digitalpals/portal@" + identity], "Config": {"Labels": labels}}


class Engine:
    def __init__(self, directory):
        self.directory = directory
        self.calls = []
        self.images = {d.DEFAULT_IMAGE: image(), NEXT: image(NEW, "0.7.1"),
                       d.TAILSCALE_IMAGE: {"Id": "sha256:" + "3" * 64}}
        self.containers = {}
        self.network_exists = False
        self.owner = False
        self.owner_ready = False
        self.sessions = []
        self.state = "NeedsLogin"
        self.auth_url = "https://login.tailscale.com/a/test-fixture"
        self.cert_enabled = False
        self.up_failures = 0
        self.foreign = False
        self.endpoint_broken = False
        self.session_unknown = False
        self.docker_available = True
        self.compose_available = True
        self.namespace_mismatch = False
        self.stdin_payloads = []
        self.loaded_archives = []
        self.offline = False
        self.endpoint_results = []
        self.endpoint_attempts = 0
        self.tun = True
        self.apt_sources = []
        self.curl_calls = []
        self.volume = None
        self.foreign_volume = False
        self.made = 0
        self.keeper_broken = False
        # How often Tailscale is asked before it has noticed a new Serve file; None: it never does.
        self.serve_lag = 0
        self.serving = {}

    def config(self):
        return json.loads((self.directory / "compose.yaml").read_text())

    def run(self, argv, *, stdin=None, timeout=60, check=True):
        self.calls.append((list(argv), {"timeout": timeout, "check": check}))
        result = self.dispatch(argv, stdin)
        if check and result.returncode:
            d.fail("command_failed", "Fixture command failed")
        return result

    def end(self, *names):
        """These containers stop, and with them the terminals that run inside."""
        for name in names:
            self.containers[name]["State"]["Running"] = False
        if ("sessions" if "sessions" in self.containers else "portal") in names:
            self.sessions = []

    def up(self, args):
        """As Compose does it: a container whose definition changed is replaced, one that is the same is started."""
        self.network_exists = True
        cfg = self.config()
        services = [name for name in ("tailscale", "sessions", "portal") if name in cfg["services"]]
        chosen = [name for name in services if name in args] if "--no-deps" in args else services
        assert "--no-deps" in args or not set(services) & set(args)
        if "--remove-orphans" in args:
            for name in set(self.containers) - set(services):
                self.end(name)
                del self.containers[name]
        for name in cfg.get("volumes", {}):
            made = {"Name": cfg["name"] + "_" + name, "Driver": cfg["volumes"][name]["driver"], "Options": cfg["volumes"][name]["driver_opts"], "Labels": cfg["volumes"][name]["labels"]}
            self.volume = self.volume or made
        for name in chosen:
            service = cfg["services"][name]
            definition = json.dumps(service, sort_keys=True)
            old = self.containers.get(name)
            if old and "--force-recreate" not in args and old["definition"] == definition:
                if old["State"]["Running"]:
                    continue
            else:
                if old:
                    self.end(name)
                self.made += 1
                source = next((i for i in self.images.values() if i["Id"] == service["image"]), {"Config": {}})
                labels = {**source["Config"].get("Labels", {}), **service["labels"], "com.docker.compose.service": name}
                self.containers[name] = {"Id": format(self.made, "064x"), "State": {}, "definition": definition, "Image": service["image"],
                                         "Config": {"Labels": labels, "Image": service["image"], "Env": [k + "=" + v for k, v in service.get("environment", {}).items()]}}
            self.containers[name]["State"]["Running"] = True
            if name == "tailscale":
                self.namespace_mismatch = False
                self.serving = json.loads((self.directory / "serve" / "serve.json").read_text())
                self.made += 1
                self.containers[name]["network"] = self.made
            else:
                self.containers[name]["network"] = self.containers["tailscale"]["network"]

    def opens_terminals(self):
        """Portal asks the `portal keep` in the other container."""
        portal, sessions = self.containers["portal"], self.containers.get("sessions")
        if "PORTAL_KEEPER=required" not in portal["Config"]["Env"]:
            return True
        understood = portal["Config"]["Labels"][d.LABEL + "keeper-protocols"].split()
        return bool(sessions and sessions["State"]["Running"] and not self.keeper_broken
                    and sessions["Config"]["Labels"][d.LABEL + "keeper-protocols"].split()[-1] in understood)

    def dispatch(self, argv, stdin):
        def out(value, rc=0):
            return d.Result(rc, json.dumps(value))
        if argv[:2] == ["docker", "info"]:
            return out("29.0", 0 if self.docker_available else 1)
        if argv[:3] == ["docker", "compose", "version"]:
            return d.Result(0 if self.compose_available else 1, "2.40.0")
        if argv[:3] == ["docker", "image", "inspect"]:
            item = self.images.get(argv[3])
            if item is None:
                item = next((i for i in self.images.values() if i["Id"] == argv[3]), None)
            return out([item]) if item else d.Result(1)
        if argv[:2] == ["docker", "pull"]:
            return d.Result(1 if self.offline else 0)
        if argv[:2] == ["docker", "load"]:
            with tarfile.open(fileobj=stdin, mode="r:") as archive:
                self.loaded_archives.append({member.name: archive.extractfile(member).read() for member in archive if member.isfile()})
                entry = json.load(archive.extractfile("manifest.json"))[0]
            self.images[entry["RepoTags"][0]] = image()
            return d.Result(0, "Loaded image")
        if argv[:2] == ["docker", "ps"]:
            return d.Result(0, "\n".join(value["Id"] for value in self.containers.values()))
        if argv[:3] == ["docker", "network", "ls"]:
            return d.Result(0, "c" * 64 if self.network_exists else "")
        if argv[:3] == ["docker", "container", "inspect"]:
            value = copy.deepcopy(next(v for v in self.containers.values() if v["Id"] == argv[3]))
            if self.foreign:
                value["Config"]["Labels"][d.LABEL + "owner"] = "foreign"
            return out([value])
        if argv[:3] == ["docker", "network", "inspect"]:
            return out([{"Labels": self.config()["networks"]["default"]["labels"]}])
        if argv[:2] == ["docker", "compose"]:
            args = argv[argv.index("--file") + 2:]
            command = args[0]
            if command == "config":
                return d.Result()
            if command == "down":
                assert "--remove-orphans" in args
                self.end(*self.containers)
                self.containers = {}
                self.network_exists = False
                return d.Result()
            if command == "up":
                if self.up_failures:
                    self.up_failures -= 1
                    return d.Result(1)
                self.up(args[1:])
                return d.Result()
        if argv[:2] == ["docker", "stop"]:
            self.end(*[name for name, value in self.containers.items() if value["Id"] in argv[4:]])
            return d.Result()
        if argv[:3] == ["docker", "volume", "inspect"]:
            if not self.volume or self.volume["Name"] != argv[3]:
                return d.Result(1, "[]")
            return out([{**self.volume, "Labels": None if self.foreign_volume else self.volume["Labels"]}])
        if argv[:3] == ["docker", "volume", "rm"]:
            assert self.volume["Name"] == argv[3] and not self.containers
            self.volume = None
            return d.Result()
        if argv[:2] == ["docker", "exec"]:
            command = argv[argv.index("--user") + 2:]
            if command[0] == "-i":
                command = command[1:]
            container_id, args = command[0], command[1:]
            service = next(name for name, value in self.containers.items() if value["Id"] == container_id)
            assert argv[argv.index("--user") + 1] == ("0:0" if service == "tailscale" else d.SERVER_USER)
            if args == ["readlink", "/proc/self/ns/net"]:
                network = 5678 if self.namespace_mismatch and service == "tailscale" else self.containers[service]["network"]
                return d.Result(0, "net:[%d]" % network)
            if args[0] == "portal":
                if args[1] == "bootstrap-status":
                    return out({"owner_exists": self.owner, "owner_ready": self.owner_ready})
                if args[1] == "owner-setup":
                    mode = args[args.index("--mode") + 1]
                    if mode == "setup" and self.owner_ready:
                        return d.Result(1, "", "Error: the owner already has a passkey; use mode add or reset\n")
                    if mode != "setup" and not self.owner:
                        return d.Result(1, "", "Error: this server has no owner yet; use mode setup\n")
                    name = args[args.index("--username") + 1] if "--username" in args else "owner"
                    return out({"token": TOKEN, "mode": mode, "username": name, "expires_at": "2026-11-06T12:30:00Z",
                                "setup_url": "https://" + FQDN + "/setup#token=" + TOKEN})
                if args[1] == "list":
                    return d.Result(1) if self.session_unknown else out({"sessions": self.sessions})
                if args[1] == "version":
                    identity = self.containers["portal"]["Image"]
                    version = next(i["Config"]["Labels"]["org.opencontainers.image.version"] for i in self.images.values() if i["Id"] == identity)
                    return out({"version": version, "metadata_schema_version": 2, "api_version": 1})
                if args[1] == "doctor":
                    return out({"ok": True, "checks": [{"name": "runtime", "ok": True}]})
            if args[0] == "tailscale":
                args = args[2:]
                if args[0] == "status":
                    return out({"BackendState": self.state, "AuthURL": self.auth_url,
                                "Version": "1.104.4", "Self": {"DNSName": FQDN + ".", "TailscaleIPs": ["100.101.102.103"]}},
                               0 if self.state == "Running" else 1)
                if args[0] == "cert":
                    return d.Result(0) if self.cert_enabled else d.Result(1, "HTTPS not enabled https://login.tailscale.com/admin/dns")
                if args[:2] == ["serve", "status"]:
                    if self.serve_lag:
                        self.serve_lag -= 1
                    elif self.serve_lag is not None:
                        self.serving = json.loads((self.directory / "serve" / "serve.json").read_text())
                    return out(self.serving)
            if args[0] == "curl":
                self.curl_calls.append(args)
                record = json.loads((self.directory / "deployment.json").read_text())
                if args[-1].startswith("https:"):
                    self.endpoint_attempts += 1
                    serve = json.loads((self.directory / "serve" / "serve.json").read_text())
                    if not serve or self.endpoint_broken or (self.endpoint_results and not self.endpoint_results.pop(0)):
                        return d.Result(22)
                return out({"api_version": 2, "public_url": record.get("public_url") or "http://127.0.0.1:8080", "capabilities": {"terminals": self.opens_terminals()}})
        if argv[:2] == ["docker", "logs"]:
            return d.Result(0, 'password="top-secret" token=example tskey-auth-12345 https://login.tailscale.com/a/private\nnormal line\n')
        if argv[0] == "apt-get":
            if argv[-1] == "update":
                source = next(x for x in argv if x.startswith("Dir::Etc::sourcelist="))
                self.apt_sources.append(Path(source.split("=", 1)[1]).read_text())
            return d.Result()
        if argv[0] in {"dnf", "systemctl"}:
            return d.Result()
        raise AssertionError("Unmocked command boundary: " + repr(argv))


def openpgp_primary_fingerprints(armored):
    """Independent v4 fingerprint calculation (RFC 4880 section 12.2)."""
    lines = armored.strip().splitlines()
    body = lines[lines.index("") + 1:-1]
    data = base64.b64decode("".join(x for x in body if not x.startswith("=")))
    fingerprints, offset = [], 0
    while offset < len(data):
        header = data[offset]
        assert header & 0x80
        if header & 0x40:
            tag, first = header & 0x3F, data[offset + 1]
            if first < 192:
                length, size = first, 1
            elif first < 224:
                length, size = ((first - 192) << 8) + data[offset + 2] + 192, 2
            else:
                assert first == 255
                length, size = int.from_bytes(data[offset + 2:offset + 6], "big"), 5
            start = offset + 1 + size
        else:
            tag, kind = (header >> 2) & 0x0F, header & 0x03
            size = {0: 1, 1: 2, 2: 4}[kind]
            length = int.from_bytes(data[offset + 1:offset + 1 + size], "big")
            start = offset + 1 + size
        packet = data[start:start + length]
        if tag == 6:
            fingerprints.append(hashlib.sha1(b"\x99" + len(packet).to_bytes(2, "big") + packet).hexdigest().upper())
        offset = start + length
    return fingerprints


class FilesystemCase(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="portal-tests-")
        self.addCleanup(self.temporary.cleanup)
        self.base = Path(self.temporary.name)
        self.root = self.base / "owned"
        self.root.mkdir(mode=0o700)
        self.directory = self.root / ID
        self.engine = Engine(self.directory)
        original = d.ensure_path

        def fixture_path(path, directory=False, uid=0, private=True):
            path = Path(path)
            if path != self.root and self.root not in path.parents:
                return original(path, directory=directory, uid=uid, private=private)
            for component in [*reversed(path.parents), path]:
                if component == self.root or self.root in component.parents:
                    info = component.lstat()
                    if stat.S_ISLNK(info.st_mode):
                        d.fail("unsafe_path", "symlink in fixture")
                    if component != path or directory:
                        if not stat.S_ISDIR(info.st_mode):
                            d.fail("unsafe_path", "directory required")
                    elif not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                        d.fail("unsafe_path", "regular file required")
                    if private and info.st_mode & 0o077:
                        d.fail("ownership_mismatch", "private modes required")
            return path

        actual_fstat = os.fstat

        def root_stat(fd):
            info = list(actual_fstat(fd))
            info[4] = 0
            return os.stat_result(info)

        self.patchers = [mock.patch.object(d, "ensure_path", side_effect=fixture_path),
                         mock.patch.object(d.os, "geteuid", return_value=0),
                         mock.patch.object(d.os, "chown"),
                         mock.patch.object(d.os, "fstat", side_effect=root_stat)]
        for patcher in self.patchers:
            patcher.start()
            self.addCleanup(patcher.stop)

    def manager(self, action, **kwargs):
        manager = d.Manager(request(action, **kwargs), self.engine, root=self.root)
        def prereqs():
            return {"docker_available": self.engine.docker_available, "compose_available": self.engine.compose_available,
                    "tun_available": self.engine.tun, "architecture": "amd64", "os_id": "debian", "os_version": "13", "root": True,
                    "tailscale_mode": manager.record.get("tailscale_mode", "kernel") if manager.record else ("kernel" if self.engine.tun else "userspace"),
                    "installed": bool(manager.record and not manager.record.get("uninstalled")),
                    "blockers": []}
        manager.prerequisites = prereqs
        return manager

    def run_action(self, action, **kwargs):
        return self.manager(action, **kwargs).execute()

    def install(self):
        return self.run_action("install")

    def record(self):
        return json.loads((self.directory / "deployment.json").read_text())

    def ready(self):
        self.install()
        self.engine.state = "Running"
        self.engine.cert_enabled = True
        self.run_action("configure_https")
        self.passkey_created()
        return self.run_action("status")

    def ready_as_0_7_0(self):
        """An installation from before `portal keep`: two containers, and terminals in Portal's own."""
        self.engine.images[d.DEFAULT_IMAGE] = image(protocols=None)
        result = self.ready()
        self.assertEqual(set(self.engine.containers), {"tailscale", "portal"})
        return result

    def ids(self):
        return {name: value["Id"] for name, value in self.engine.containers.items()}

    def terminals(self, count=1):
        self.engine.sessions = [{"active": True} for _ in range(count)]

    def passkey_created(self):
        """What the person's browser does with the setup link."""
        self.engine.owner = self.engine.owner_ready = True

    def assert_error(self, code, callback):
        with self.assertRaises(d.DeployError) as raised:
            callback()
        self.assertEqual(raised.exception.code, code)

    def mount_table(self, *mountpoints, raw=None):
        def escaped(value):
            return str(value).replace("\\", "\\134").replace(" ", "\\040").replace("\t", "\\011").replace("\n", "\\012")
        lines = ["1 0 8:1 / / rw - ext4 /dev/root rw"]
        # Same device as /, with a different filesystem root: a bind mount.
        lines += [str(i + 2) + " 1 8:1 /external " + escaped(path) + " rw shared:1 - ext4 /dev/root rw" for i, path in enumerate(mountpoints)]
        original = Path.read_text
        def read_text(path, *args, **kwargs):
            if str(path) == "/proc/self/mountinfo":
                return raw if raw is not None else "\n".join(lines) + "\n"
            return original(path, *args, **kwargs)
        return mock.patch.object(d.Path, "read_text", read_text)


class LifecycleTests(FilesystemCase):
    def test_inspect_is_read_only(self):
        result = self.run_action("inspect")
        self.assertFalse(result["data"]["installed"])
        self.assertEqual(list(self.root.iterdir()), [])

    def test_status_missing_never_creates_files(self):
        self.assertEqual(self.run_action("status")["phase"], "not_installed")
        self.assertEqual(list(self.root.iterdir()), [])

    def test_install_and_repeat_preserve_identity_and_data(self):
        response = self.install()
        self.assertEqual(response["phase"], "awaiting_login")
        self.assertEqual(response["data"]["auth_url"], self.engine.auth_url)
        initial = self.record()
        (self.directory / "data" / "sentinel").write_text("durable")
        self.run_action("install", image_archive="/unused-on-idempotent-retry.tar", image_archive_sha256="0" * 64)
        self.assertEqual(self.record()["owner_token"], initial["owner_token"])
        self.assertEqual(self.record()["image_id"], OLD)
        self.assertEqual((self.directory / "data" / "sentinel").read_text(), "durable")
        self.assertEqual(json.loads((self.directory / "serve" / "serve.json").read_text()), {})
        for path in [self.directory, self.directory / "data", self.directory / "tailscale-state", self.directory / "deployment.json"]:
            self.assertEqual(path.stat().st_mode & 0o077, 0)

    def test_private_https_comes_before_the_owner_passkey(self):
        self.install()
        self.engine.state = "NeedsMachineAuth"
        response = self.run_action("status")
        self.assertEqual(response["phase"], "awaiting_approval")
        self.assertEqual(response["data"]["approval_url"], self.engine.auth_url)
        self.engine.state = "Running"
        self.assertEqual(self.run_action("configure_https")["phase"], "awaiting_https")
        self.engine.cert_enabled = True
        response = self.run_action("configure_https")
        # Passkeys need the HTTPS name, so Serve opens before an owner exists;
        # the server accepts owner creation only with a setup link.
        self.assertEqual(response["phase"], "awaiting_owner")
        self.assertTrue(response["data"]["https_ready"])
        self.assertFalse(response["data"]["owner_ready"])
        serve = json.loads((self.directory / "serve" / "serve.json").read_text())
        self.assertTrue(serve["TCP"]["443"]["HTTPS"])
        self.assertFalse(serve["AllowFunnel"])
        self.assertNotIn("owner_setup", response["data"])

        response = self.run_action("owner_setup", mode="setup", username="owner")
        self.assertEqual(response["phase"], "awaiting_owner")
        self.assertEqual(response["data"]["owner_setup"], {"token": TOKEN, "mode": "setup", "username": "owner",
                                                           "expires_at": "2026-11-06T12:30:00Z"})
        self.assertEqual(response["data"]["public_url"], "https://" + FQDN)
        setup = [a for a, _ in self.engine.calls if "owner-setup" in a][-1]
        self.assertEqual(setup[setup.index("--user") + 1], d.SERVER_USER)
        self.assertEqual(setup[setup.index("portal"):], ["portal", "owner-setup", "--json", "--mode", "setup", "--username", "owner"])
        self.assertNotIn(TOKEN, json.dumps(self.record()))

        self.passkey_created()
        self.assertEqual(self.run_action("status")["phase"], "ready")
        self.assert_error("owner_setup_failed", lambda: self.run_action("owner_setup", mode="setup", username="owner"))
        with self.assertRaises(d.DeployError) as raised:
            self.run_action("owner_setup", mode="setup")
        self.assertIn("already has a passkey", str(raised.exception))
        for mode in ("add", "reset"):
            self.assertEqual(self.run_action("owner_setup", mode=mode)["data"]["owner_setup"]["mode"], mode)

    def test_owner_setup_needs_tailscale_and_private_https(self):
        self.install()
        self.assert_error("tailscale_not_ready", lambda: self.run_action("owner_setup", mode="setup", username="owner"))
        self.engine.state = "Running"
        self.assert_error("https_not_ready", lambda: self.run_action("owner_setup", mode="setup", username="owner"))
        self.assertFalse(any("owner-setup" in a for a, _ in self.engine.calls))

    def test_doctor_checks_application_and_tls(self):
        self.ready()
        result = self.run_action("doctor")
        self.assertTrue(result["data"]["healthy"])
        self.engine.endpoint_broken = True
        result = self.run_action("doctor")
        self.assertFalse(result["data"]["healthy"])
        self.assertEqual(result["phase"], "awaiting_https")

    def test_update_active_and_unknown_sessions_rejected_before_mutation(self):
        self.ready_as_0_7_0()
        self.engine.sessions = [{"active": True}]
        before = len(self.engine.calls)
        self.assert_error("active_sessions", lambda: self.run_action("update", image=NEXT))
        self.assertFalse(any("stop" in args for args, _ in self.engine.calls[before:]))
        self.engine.session_unknown = True
        self.assert_error("session_state_unknown", lambda: self.run_action("backup"))

    def test_update_explicit_interrupt_recreates_dependents_preserves_selection(self):
        self.ready_as_0_7_0()
        owner = self.record()["owner_token"]
        self.engine.sessions = [{"active": True}]
        result = self.run_action("update", image=NEXT, allow_session_interruptions=True)
        self.assertEqual(result["phase"], "ready")
        self.assertEqual(self.record()["image"], NEXT)
        self.assertEqual(self.record()["previous_image"]["image_id"], OLD)
        self.assertEqual(self.record()["owner_token"], owner)
        force = [a for a, _ in self.engine.calls if "--force-recreate" in a]
        self.assertTrue(force)
        self.assertTrue(all("--no-deps" not in a for a in force))
        # That was the last time: from now on terminals have a container of their own.
        self.assertEqual(set(self.engine.containers), {"tailscale", "sessions", "portal"})
        self.assertEqual(self.engine.sessions, [])
        self.assertEqual(self.record()["keeper"], {"image_id": NEW, "version": "0.7.1", "protocols": [1]})

    def test_update_waits_for_asynchronous_serve_readiness(self):
        self.ready()
        self.engine.endpoint_results = [False, True]
        self.engine.endpoint_attempts = 0
        with mock.patch.object(d.time, "sleep") as sleep:
            result = self.run_action("update", image=NEXT)
        self.assertEqual(result["phase"], "ready")
        self.assertEqual(self.record()["image_id"], NEW)
        self.assertGreaterEqual(self.engine.endpoint_attempts, 2)
        sleep.assert_called_once_with(1)

    def test_permanent_https_failure_preserves_committed_candidate(self):
        self.ready()
        self.engine.endpoint_broken = True
        manager = self.manager("update", image=NEXT)
        # Fake only the polling clock; no unit test waits for the 30s deadline.
        original = manager.wait_update_https
        def polling():
            with mock.patch.object(d.time, "monotonic", side_effect=range(100)), mock.patch.object(d.time, "sleep"):
                return original()
        manager.wait_update_https = polling
        with self.assertRaises(d.DeployError) as raised:
            manager.execute()
        self.assertEqual(raised.exception.code, "endpoint_not_ready")
        self.assertGreater(self.engine.endpoint_attempts, 1)
        self.assertEqual(self.record()["image_id"], NEW)
        self.assertEqual(self.record()["operation"]["phase"], "update_committed")

    def test_candidate_stays_private_until_committed_and_retries_preserve_writes(self):
        self.ready()
        database = self.directory / "data" / "portal.db"
        database.write_bytes(b"before update")
        manager = self.manager("update", image=NEXT)
        wait = manager.wait_server
        phases = []
        def interrupt_published_candidate():
            result = wait()
            phase = self.record()["operation"]["phase"]
            phases.append(phase)
            config = json.loads((self.directory / "serve" / "serve.json").read_text())
            if phase == "candidate":
                self.assertEqual(config, {})
                return result
            self.assertEqual(phase, "update_committed")
            self.assertTrue(config)
            database.write_bytes(b"newly accepted sync and vault writes")
            raise KeyboardInterrupt()
        manager.wait_server = interrupt_published_candidate
        with self.assertRaises(KeyboardInterrupt):
            manager.execute()
        self.assertEqual(phases, ["candidate", "update_committed"])
        retry = self.manager("install")
        retry.restore_snapshot = mock.Mock(side_effect=AssertionError("published data rolled back"))
        self.assertEqual(retry.execute()["phase"], "ready")
        self.assertEqual(self.record()["image_id"], NEW)
        self.assertEqual(database.read_bytes(), b"newly accepted sync and vault writes")
        self.assertNotIn("operation", self.record())

    def test_https_poll_retries_a_timed_out_probe_and_missing_status(self):
        self.ready()
        manager = self.manager("install")
        manager.load()
        manager.ownership()
        network = manager.network_status()
        with mock.patch.object(manager, "network_status", side_effect=[{}, network, network]), \
                mock.patch.object(manager, "endpoint_ready", side_effect=[d.DeployError("command_timeout", "probe timed out"), True]) as probe, \
                mock.patch.object(d.time, "sleep") as sleep:
            manager.wait_update_https()
        self.assertEqual(probe.call_count, 2)
        self.assertEqual(sleep.call_count, 2)

    def test_failed_update_rolls_back_exact_original_id_and_selection(self):
        self.ready()
        self.engine.up_failures = 1
        self.assert_error("update_rolled_back", lambda: self.run_action("update", image=NEXT))
        self.assertEqual(self.record()["image_id"], OLD)
        self.assertEqual(self.record()["image"], d.DEFAULT_IMAGE)
        self.assertNotIn("operation", self.record())
        self.assertEqual(self.engine.containers["portal"]["Image"], OLD)

    def test_failed_update_restores_database_snapshot_not_only_image(self):
        self.ready()
        database = self.directory / "data" / "portal.db"
        database.write_bytes(b"before migration")
        manager = self.manager("update", image=NEXT)
        original = manager.start
        def failed_migration(recreate=False):
            if manager.record["image_id"] == NEW:
                database.write_bytes(b"failed migration changed data")
                d.fail("server_not_ready", "fixture migration failure")
            original(recreate)
        manager.start = failed_migration
        self.assert_error("update_rolled_back", manager.execute)
        self.assertEqual(database.read_bytes(), b"before migration")
        self.assertTrue(list((self.directory / "backups").glob("pre-update-*.tar.gz")))

    def test_rollback_retry_after_serve_reopens_preserves_new_durable_writes(self):
        self.ready()
        database = self.directory / "data" / "portal.db"
        database.write_bytes(b"pre-update")
        manager = self.manager("update", image=NEXT)
        start, wait = manager.start, manager.wait_server
        def failed_candidate(recreate=False):
            if manager.record["image_id"] == NEW:
                database.write_bytes(b"bad migration")
                d.fail("server_not_ready", "failed candidate")
            start(recreate)
        def interrupt_after_reopen():
            wait()
            self.assertEqual(self.engine.containers["portal"]["Image"], OLD)
            self.assertTrue(json.loads((self.directory / "serve" / "serve.json").read_text()))
            self.assertEqual(self.record()["operation"]["phase"], "rollback_committed")
            self.assertEqual(database.read_bytes(), b"pre-update")
            # A client can now acceptably write sync/vault data on the old version.
            database.write_bytes(b"new accepted sync and vault writes")
            with database.open("rb") as stream:
                os.fsync(stream.fileno())
            raise KeyboardInterrupt()
        manager.start, manager.wait_server = failed_candidate, interrupt_after_reopen
        with self.assertRaises(KeyboardInterrupt):
            manager.execute()
        before = len(self.engine.calls)
        self.engine.sessions = [{"active": True}]
        self.assertEqual(self.run_action("install")["phase"], "ready")
        self.assertEqual(database.read_bytes(), b"new accepted sync and vault writes")
        self.assertNotIn("operation", self.record())
        self.assertFalse(any("stop" in argv or "--force-recreate" in argv for argv, _ in self.engine.calls[before:]))

    def test_rollback_recovery_at_each_durable_boundary(self):
        # Before restore, during restore, after data fsync, after journal commit,
        # and after service start. Replays before commit are safe while stopped;
        # replays after commit may only resume, never restore the snapshot again.
        for boundary in ("before_restore", "partial_restore", "restored", "committed", "started"):
            with self.subTest(boundary=boundary):
                if self.directory.exists():
                    self.run_action("uninstall", delete_data=True, allow_session_interruptions=True)
                self.ready()
                database = self.directory / "data" / "portal.db"
                database.write_bytes(b"pre-update")
                candidate = self.manager("update", image=NEXT)
                candidate.start = mock.Mock(side_effect=KeyboardInterrupt())
                with self.assertRaises(KeyboardInterrupt):
                    candidate.execute()
                database.write_bytes(b"candidate migration")
                recovery = self.manager("install")
                original_restore, original_start, original_save = recovery.restore_snapshot, recovery.start, recovery.save
                def restore(name, in_place=False):
                    self.assertFalse(in_place)
                    self.assertFalse(recovery.running_services())
                    self.assertEqual(json.loads((self.directory / "serve" / "serve.json").read_text()), {})
                    if boundary == "before_restore":
                        raise KeyboardInterrupt()
                    if boundary == "partial_restore":
                        database.unlink()
                        raise KeyboardInterrupt()
                    original_restore(name)
                    if boundary == "restored":
                        raise KeyboardInterrupt()
                def save():
                    original_save()
                    if boundary == "committed" and recovery.record.get("operation", {}).get("phase") == "rollback_committed":
                        raise KeyboardInterrupt()
                def start(recreate=False):
                    self.assertEqual(self.record()["operation"]["phase"], "rollback_committed")
                    self.assertEqual(database.read_bytes(), b"pre-update")
                    original_start(recreate)
                    if boundary == "started":
                        raise KeyboardInterrupt()
                recovery.restore_snapshot, recovery.start, recovery.save = restore, start, save
                with self.assertRaises(KeyboardInterrupt):
                    recovery.execute()
                retry = self.manager("install")
                if boundary in {"committed", "started"}:
                    retry.restore_snapshot = mock.Mock(side_effect=AssertionError("committed rollback restored twice"))
                self.assertEqual(retry.execute()["phase"], "ready")
                self.assertEqual(database.read_bytes(), b"pre-update")
                self.assertNotIn("operation", self.record())

    def test_rollback_durability_failure_cannot_resume_services(self):
        self.ready()
        database = self.directory / "data" / "portal.db"
        database.write_bytes(b"pre-update")
        candidate = self.manager("update", image=NEXT)
        candidate.start = mock.Mock(side_effect=KeyboardInterrupt())
        with self.assertRaises(KeyboardInterrupt):
            candidate.execute()
        database.write_bytes(b"candidate migration")
        fsync = d.fsync_directory
        def fail_final_fsync(path):
            if Path(path) == self.directory and database.read_bytes() == b"pre-update":
                raise OSError("simulated durability failure after restore rename")
            fsync(path)
        with mock.patch.object(d, "fsync_directory", side_effect=fail_final_fsync), self.assertRaises(OSError):
            self.run_action("install")
        self.assertFalse(any(v["State"]["Running"] for v in self.engine.containers.values()))
        self.assertEqual(json.loads((self.directory / "serve" / "serve.json").read_text()), {})
        self.assertEqual(self.record()["operation"]["phase"], "rollback_restoring")
        self.assertEqual(self.run_action("install")["phase"], "ready")
        self.assertEqual(database.read_bytes(), b"pre-update")

    def test_sidecar_namespace_change_detected_and_guarded(self):
        self.ready()
        self.engine.namespace_mismatch = True
        result = self.run_action("status")
        self.assertFalse(result["data"]["network_namespace_consistent"])
        self.assertNotEqual(result["phase"], "ready")
        self.engine.sessions = [{"active": True}]
        self.assert_error("active_sessions", lambda: self.run_action("install"))
        result = self.run_action("update", image=d.DEFAULT_IMAGE, allow_session_interruptions=True)
        self.assertEqual(result["phase"], "ready")
        self.assertTrue(result["data"]["network_namespace_consistent"])

    def test_backup_refuses_nested_mounts_and_symlinks(self):
        self.ready()
        (self.directory / "data" / "external").symlink_to("/etc/passwd")
        self.assert_error("unsafe_path", lambda: self.run_action("backup"))
        self.assertTrue(self.engine.containers["portal"]["State"]["Running"])

    def test_mountinfo_finds_same_filesystem_directory_and_file_binds_without_walking(self):
        self.install()
        manager = self.manager("backup")
        data = self.directory / "data"
        (data / "external").mkdir(mode=0o700)
        (data / "portal.db").write_bytes(b"keep")
        for mounted in (self.directory, data, data / "external", data / "portal.db",
                        data / "space tab\tnewline\nslash\\name"):
            with self.subTest(mounted=mounted), self.mount_table(mounted), \
                    mock.patch.object(d.os.path, "ismount", return_value=False), \
                    mock.patch.object(d.os, "walk", side_effect=AssertionError("walked before mount check")):
                self.assert_error("unsafe_path", lambda: manager.check_no_mounts(self.directory))
        with self.mount_table(self.root / (ID + "-sibling") / "data", self.root / "elsewhere"):
            manager.check_no_mounts(self.directory)
        self.assertEqual((data / "portal.db").read_bytes(), b"keep")

    def test_mount_guard_covers_all_snapshot_inputs_restore_and_destructive_uninstall(self):
        self.ready()
        sentinel = self.directory / "data" / "portal.db"
        sentinel.write_bytes(b"preserve")
        self.run_action("update", image=NEXT)
        backup = self.record()["pre_update_backup"]
        for mount in (self.directory / "data" / "portal.db", self.directory / "tailscale-state",
                      self.directory / "serve" / "serve.json", self.directory / "compose.yaml", Path(backup)):
            with self.subTest(mount=mount), self.mount_table(mount):
                manager = self.manager("backup")
                manager.load()
                with mock.patch.object(d.tarfile, "open", side_effect=AssertionError("tar accessed before mount check")):
                    self.assert_error("unsafe_path", lambda: manager.create_snapshot(manager.backup_path()))
                    self.assert_error("unsafe_path", lambda: manager.restore_snapshot(backup))
                self.assert_error("unsafe_path", lambda: self.run_action("uninstall", delete_data=True))
                self.assertEqual(sentinel.read_bytes(), b"preserve")

    def test_mountinfo_unavailable_or_malformed_fails_closed(self):
        manager = self.manager("backup")
        for table in ("", "not mountinfo\n", "1 0 8:1 / relative rw - ext4 /dev/root rw\n"):
            with self.subTest(table=table), self.mount_table(raw=table):
                self.assert_error("unsafe_path", lambda: manager.check_no_mounts(self.directory))

    def test_new_install_refuses_preexisting_foreign_compose_project(self):
        self.engine.containers["portal"] = {"Id": "a" * 64, "State": {"Running": True},
                                         "Config": {"Labels": {"com.docker.compose.service": "portal"}}}
        self.assert_error("ownership_mismatch", self.install)
        self.assertFalse(any("up" in a or "stop" in a or "down" in a for a, _ in self.engine.calls))

    def test_recovery_cannot_interrupt_new_sessions_without_consent(self):
        self.ready_as_0_7_0()
        manager = self.manager("update", image=NEXT)
        manager.start = mock.Mock(side_effect=KeyboardInterrupt())
        with self.assertRaises(KeyboardInterrupt):
            manager.execute()
        # Simulate a candidate started by Docker just before SSH cancellation.
        self.engine.containers["portal"]["State"]["Running"] = True
        self.engine.sessions = [{"active": True}]
        self.assert_error("active_sessions", lambda: self.run_action("install"))

    def test_cancelled_update_is_journaled_and_recovered(self):
        self.ready()
        manager = self.manager("update", image=NEXT)
        start = manager.start
        def cancel(recreate=False):
            if manager.record["image_id"] == NEW:
                raise KeyboardInterrupt()
            start(recreate)
        manager.start = cancel
        with self.assertRaises(KeyboardInterrupt):
            manager.execute()
        self.assertEqual(self.record()["operation"]["kind"], "update")
        self.assertTrue(self.run_action("status")["data"]["recovery_required"])
        self.assertNotEqual(self.run_action("status")["phase"], "ready")
        self.run_action("install")
        self.assertEqual(self.record()["image_id"], OLD)
        self.assertNotIn("operation", self.record())

    def test_interrupted_initial_install_can_resume(self):
        manager = self.manager("install")
        manager.start = mock.Mock(side_effect=KeyboardInterrupt())
        with self.assertRaises(KeyboardInterrupt):
            manager.execute()
        self.assertEqual(self.record()["operation"]["kind"], "install")
        result = self.run_action("install")
        self.assertEqual(result["phase"], "awaiting_login")
        self.assertNotIn("operation", self.record())

    def test_cancellation_before_ownership_record_never_publishes_unowned_directory(self):
        original = d.atomic_json
        def interrupt(path, value):
            if Path(path).name == "deployment.json":
                raise KeyboardInterrupt()
            original(path, value)
        with mock.patch.object(d, "atomic_json", side_effect=interrupt), self.assertRaises(KeyboardInterrupt):
            self.install()
        self.assertFalse(self.directory.exists())
        self.assertFalse(list(self.root.glob(".prepare-*")))
        self.assertEqual(self.install()["phase"], "awaiting_login")

    def test_install_retry_with_live_sessions_is_a_true_noop(self):
        self.ready()
        self.engine.sessions = [{"active": True}]
        before = len(self.engine.calls)
        self.assertEqual(self.run_action("install")["phase"], "ready")
        self.assertFalse(any("up" in a or "stop" in a for a, _ in self.engine.calls[before:]))

    def test_initial_install_succeeds_offline_with_exact_cached_images(self):
        self.engine.offline = True
        self.assertEqual(self.install()["phase"], "awaiting_login")
        self.assertFalse(any(argv[:2] == ["docker", "pull"] for argv, _ in self.engine.calls))
        self.assertTrue(any(argv == ["docker", "image", "inspect", d.TAILSCALE_IMAGE] for argv, _ in self.engine.calls))

    def test_initial_install_pulls_missing_pinned_sidecar(self):
        del self.engine.images[d.TAILSCALE_IMAGE]
        self.assertEqual(self.install()["phase"], "awaiting_login")
        self.assertTrue(any(argv == ["docker", "pull", d.TAILSCALE_IMAGE] for argv, _ in self.engine.calls))

    def test_cancelled_public_url_change_cannot_recreate_without_session_consent(self):
        self.engine.images[d.DEFAULT_IMAGE] = image(protocols=None)
        self.install()
        self.engine.state = "Running"
        record = self.record()
        record["public_url"] = "https://" + FQDN
        d.atomic_json(self.directory / "deployment.json", record)
        self.engine.sessions = [{"active": True}]
        self.assertFalse(self.run_action("status")["data"]["configuration_current"])
        self.assert_error("active_sessions", lambda: self.run_action("install"))
        self.assert_error("active_sessions", lambda: self.run_action("configure_https"))
        self.run_action("install", allow_session_interruptions=True)
        self.assertTrue(self.run_action("status")["data"]["configuration_current"])

    def test_consistent_private_backup_and_restart(self):
        self.ready()
        (self.directory / "data" / "portal.db").write_bytes(b"test database")
        (self.directory / "tailscale-state" / "tailscaled.state").write_bytes(b"test identity")
        response = self.run_action("backup")
        backup = Path(response["data"]["backup_path"])
        self.assertEqual(backup.stat().st_mode & 0o777, 0o600)
        with tarfile.open(backup) as archive:
            self.assertEqual(archive.extractfile("data/portal.db").read(), b"test database")
            self.assertEqual(archive.extractfile("tailscale-state/tailscaled.state").read(), b"test identity")
            self.assertFalse(any(x.name.startswith("backups") or x.issym() for x in archive))
        self.assertTrue(all(v["State"]["Running"] for v in self.engine.containers.values()))
        self.assertNotIn("operation", self.record())

    def test_cancelled_backup_resumes_services_on_retry(self):
        self.ready()
        record = self.record()
        record["operation"] = {"kind": "backup", "running_services": ["tailscale", "portal"]}
        d.atomic_json(self.directory / "deployment.json", record)
        for value in self.engine.containers.values():
            value["State"]["Running"] = False
        self.run_action("install")
        self.assertTrue(all(v["State"]["Running"] for v in self.engine.containers.values()))
        self.assertNotIn("operation", self.record())

    def test_uninstall_retains_data_and_explicit_delete_removes_only_owned_path(self):
        self.ready()
        sentinel = self.directory / "data" / "sentinel"
        sentinel.write_text("retain")
        result = self.run_action("uninstall")
        self.assertTrue(result["data"]["data_retained"])
        self.assertTrue(sentinel.exists())
        self.assertEqual(self.run_action("status")["phase"], "not_installed")
        self.assertFalse(self.engine.containers)
        sibling = self.root / "other"
        sibling.mkdir(mode=0o700)
        self.run_action("uninstall", delete_data=True)
        self.assertFalse(self.directory.exists())
        self.assertTrue(sibling.exists())

    def test_foreign_resources_are_never_stopped(self):
        self.install()
        self.engine.foreign = True
        before = len(self.engine.calls)
        self.assert_error("ownership_mismatch", lambda: self.run_action("uninstall", delete_data=True))
        self.assertFalse(any("down" in a or "stop" in a for a, _ in self.engine.calls[before:]))

    def test_unowned_directory_and_symlink_refused(self):
        self.directory.mkdir(mode=0o700)
        self.assert_error("unowned_installation", self.install)
        self.directory.rmdir()
        self.directory.symlink_to(self.base, target_is_directory=True)
        self.assert_error("unsafe_path", self.install)

    def test_lock_contention_is_nonblocking(self):
        one, two = self.manager("install"), self.manager("install")
        with one.locked():
            self.assert_error("deployment_busy", two.execute)

    def test_logs_are_bounded_and_redacted(self):
        self.install()
        logs = self.run_action("logs")["data"]["logs"]
        for secret in ("top-secret", "tskey-auth-12345", "login.tailscale.com", "token=example"):
            self.assertNotIn(secret, logs)
        self.assertIn("normal line", logs)

    def test_downgrade_is_rejected(self):
        self.ready()
        self.run_action("update", image=NEXT)
        self.assert_error("downgrade_rejected", lambda: self.run_action("update", image=d.DEFAULT_IMAGE))

    def test_docker_install_requires_explicit_boolean_consent(self):
        manager = self.manager("install")
        self.assert_error("docker_consent_required", lambda: manager.install_docker(manager.prerequisites()))
        self.assertFalse(any(a[0] == "apt-get" for a, _ in self.engine.calls))

    def system_paths(self, ca_bundle=True, systemd=True):
        """Package configuration targets redirected into the fixture."""
        system = self.base / "system"
        (system / "sources.list.d").mkdir(parents=True, exist_ok=True)
        (system / "run-systemd").mkdir(exist_ok=True) if systemd else None
        if ca_bundle:
            (system / "ca.crt").write_text("bundle")
        stack = contextlib.ExitStack()
        for name, value in (("DOCKER_APT_KEYRING", system / "keyrings" / "portal-docker.asc"),
                            ("DOCKER_APT_SOURCE", system / "sources.list.d" / "portal-docker.list"),
                            ("APT_SOURCE_PARTS", system / "sources.list.d"),
                            ("DOCKER_RPM_KEYRING", system / "rpm-gpg" / "portal-docker.asc"),
                            ("DOCKER_DNF_REPO", system / "yum.repos.d" / "portal-docker.repo"),
                            ("CA_BUNDLE", system / "ca.crt"), ("SYSTEMD_RUNTIME", system / "run-systemd")):
            stack.enter_context(mock.patch.object(d, name, value))
        keyrings = system / "usr-keyrings"
        keyrings.mkdir(exist_ok=True)
        for os_id in ("debian", "ubuntu"):
            (keyrings / (os_id + "-archive-keyring.pgp")).write_text("fixture")
        original = d.archive_keyring
        stack.enter_context(mock.patch.object(d, "archive_keyring", lambda os_id: original(os_id, keyrings)))
        stack.enter_context(mock.patch.object(d, "ensure_path", side_effect=lambda path, **_: Path(path)))
        return system, stack

    def install_docker_on(self, os_id, version, architecture="amd64", **paths):
        manager = self.manager("install", install_docker=True)
        prerequisites = {**manager.prerequisites(), "os_id": os_id, "os_version": version, "architecture": architecture}
        system, stack = self.system_paths(**paths)
        with stack:
            manager.install_docker(prerequisites)
        return system

    def test_docker_install_uses_isolated_authenticated_distro_sources(self):
        manager = self.manager("install", install_docker=True)
        _, stack = self.system_paths()
        with stack:
            manager.install_docker(manager.prerequisites())
        apt = [a for a, _ in self.engine.calls if a[0] == "apt-get"]
        self.assertEqual(len(apt), 2)
        self.assertTrue(all("APT::Get::AllowUnauthenticated=false" in a for a in apt))
        self.assertTrue(all(any(x.startswith("Dir::State::lists=") for x in a) for a in apt))
        self.assertTrue(all("Dir::Etc::sourceparts=-" in a for a in apt))
        self.assertEqual(apt[-1][-3:], ["docker.io", "docker-cli", "docker-compose"])
        self.assertNotIn("docker-compose-v2", apt[-1])

    def test_archive_keyring_prefers_regular_pgp_and_refuses_links(self):
        keyrings = self.base / "keyrings"
        keyrings.mkdir()
        (keyrings / "debian-archive-keyring.pgp").write_text("real")
        (keyrings / "debian-archive-keyring.gpg").symlink_to("debian-archive-keyring.pgp")
        (keyrings / "ubuntu-archive-keyring.gpg").write_text("real")
        with mock.patch.object(d, "ensure_path", side_effect=lambda path, **_: Path(path)):
            self.assertEqual(d.archive_keyring("debian", keyrings).name, "debian-archive-keyring.pgp")
            self.assertEqual(d.archive_keyring("ubuntu", keyrings).name, "ubuntu-archive-keyring.gpg")
            (keyrings / "debian-archive-keyring.pgp").unlink()
            (keyrings / "elsewhere.pgp").write_text("other")
            (keyrings / "debian-archive-keyring.pgp").symlink_to("elsewhere.pgp")
            self.assert_error("missing_prerequisite", lambda: d.archive_keyring("debian", keyrings))

    def test_docker_install_platform_matrix(self):
        cases = {("debian", "13", "amd64"): ("apt_distro", "trixie"), ("ubuntu", "26.04", "arm64"): ("apt_distro", "resolute"),
                 ("debian", "12", "amd64"): ("apt_docker", "bookworm"), ("ubuntu", "22.04", "arm64"): ("apt_docker", "jammy"),
                 ("fedora", "43", "amd64"): ("dnf", "fedora"), ("rhel", "9.4", "amd64"): ("dnf", "rhel"),
                 ("rocky", "10.0", "arm64"): ("dnf", "centos"), ("almalinux", "9.6", "amd64"): ("dnf", "centos"),
                 ("debian", "11", "amd64"): None, ("ubuntu", "20.04", "amd64"): None, ("rhel", "8.10", "amd64"): None,
                 ("arch", None, "amd64"): None, ("debian", "13", "riscv64"): None}
        for (os_id, version, arch), expected in cases.items():
            self.assertEqual(d.docker_install_method({"os_id": os_id, "os_version": version, "architecture": arch}), expected, (os_id, version))

    def test_docker_repository_install_pins_embedded_key_and_persists_updates(self):
        system = self.install_docker_on("debian", "12")
        self.assertEqual((system / "keyrings" / "portal-docker.asc").read_text(), d.DOCKER_APT_KEY)
        self.assertEqual(oct((system / "keyrings" / "portal-docker.asc").stat().st_mode & 0o777), "0o644")
        sources = self.engine.apt_sources[-1]
        docker_line = "deb [arch=amd64 signed-by=" + str(system / "keyrings" / "portal-docker.asc") + "] https://download.docker.com/linux/debian bookworm stable\n"
        self.assertIn(docker_line, sources)
        self.assertIn("signed-by=" + str(system / "usr-keyrings" / "debian-archive-keyring.pgp") + "] https://deb.debian.org/debian bookworm main", sources)
        self.assertNotIn("trusted=yes", sources)
        install = [a for a, _ in self.engine.calls if a[0] == "apt-get" and "install" in a][-1]
        self.assertEqual(install[-4:], d.DOCKER_PACKAGES)
        self.assertEqual((system / "sources.list.d" / "portal-docker.list").read_text(), docker_line)
        self.assertIn(["systemctl", "enable", "--now", "docker"], [a for a, _ in self.engine.calls])

    def test_operator_docker_source_is_not_duplicated_with_a_conflicting_key(self):
        system = self.base / "system" / "sources.list.d"
        system.mkdir(parents=True)
        (system / "docker.list").write_text("deb [signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu jammy stable\n")
        self.install_docker_on("ubuntu", "22.04", "arm64")
        self.assertFalse((system / "portal-docker.list").exists())
        self.assertIn("https://ports.ubuntu.com/ubuntu-ports jammy-security main universe", self.engine.apt_sources[-1])

    def test_missing_ca_bundle_bootstraps_certificates_from_signed_http_metadata(self):
        self.install_docker_on("ubuntu", "24.04", ca_bundle=False)
        first, second = self.engine.apt_sources
        self.assertIn("http://archive.ubuntu.com/ubuntu noble main universe", first)
        self.assertNotIn("https://", first)
        self.assertIn("https://archive.ubuntu.com/ubuntu noble main universe", second)
        installs = [a for a, _ in self.engine.calls if a[0] == "apt-get" and "install" in a]
        self.assertEqual(installs[0][-1], "ca-certificates")
        self.assertEqual(installs[1][-2:], ["docker.io", "docker-compose-v2"])

    def test_dnf_install_uses_embedded_rpm_key_without_erasing_packages(self):
        system = self.install_docker_on("rocky", "9.4")
        repo = (system / "yum.repos.d" / "portal-docker.repo").read_text()
        self.assertIn("baseurl=https://download.docker.com/linux/centos/9/x86_64/stable\n", repo)
        self.assertIn("gpgcheck=1\n", repo)
        self.assertIn("gpgkey=file://" + str(system / "rpm-gpg" / "portal-docker.asc"), repo)
        self.assertEqual((system / "rpm-gpg" / "portal-docker.asc").read_text(), d.DOCKER_RPM_KEY)
        dnf = [a for a, _ in self.engine.calls if a[0] == "dnf"]
        self.assertEqual(len(dnf), 1)
        self.assertEqual(dnf[0][-4:], d.DOCKER_PACKAGES)
        self.assertFalse(any("--allowerasing" in a for a in dnf[0]))

    def test_docker_install_refuses_unsupported_or_non_systemd_hosts(self):
        self.assert_error("systemd_required", lambda: self.install_docker_on("debian", "13", systemd=False))
        self.assert_error("unsupported_docker_install", lambda: self.install_docker_on("debian", "11"))
        self.assertFalse(any(a[0] in {"apt-get", "dnf"} for a, _ in self.engine.calls))

    def test_embedded_docker_keys_match_pinned_fingerprints(self):
        self.assertEqual(openpgp_primary_fingerprints(d.DOCKER_APT_KEY), ["9DC858229FC7DD38854AE2D88D81803C0EBFCD88"])
        self.assertEqual(openpgp_primary_fingerprints(d.DOCKER_RPM_KEY), ["060A61C51B558A7F742B77AAC52FEB6B621E9F35"])

    def test_missing_tun_installs_userspace_sidecar_without_network_capabilities(self):
        self.engine.tun = False
        self.assertEqual(self.install()["data"]["tailscale_mode"], "userspace")
        self.assertEqual(self.record()["tailscale_mode"], "userspace")
        tail = self.engine.config()["services"]["tailscale"]
        self.assertNotIn("devices", tail)
        self.assertNotIn("cap_add", tail)
        self.assertEqual(tail["cap_drop"], ["ALL"])
        self.assertEqual(tail["environment"]["TS_USERSPACE"], "true")
        self.assertEqual(tail["environment"]["TS_SOCKS5_SERVER"], "127.0.0.1:1055")
        self.assertNotIn("ports", tail)
        self.engine.state = "Running"
        self.engine.cert_enabled = True
        response = self.run_action("configure_https")
        self.assertEqual(response["phase"], "awaiting_owner")
        self.assertTrue(response["data"]["https_ready"])
        https = [a for a in self.engine.curl_calls if a[-1].startswith("https:")]
        self.assertTrue(https)
        self.assertTrue(all(a[1:3] == ["--proxy", "socks5://127.0.0.1:1055"] and "--noproxy" not in a for a in https))

    def test_kernel_networking_keeps_tun_and_existing_records_keep_their_mode(self):
        self.install()
        self.assertEqual(self.record()["tailscale_mode"], "kernel")
        tail = self.engine.config()["services"]["tailscale"]
        self.assertEqual(tail["devices"], ["/dev/net/tun:/dev/net/tun:rw"])
        self.engine.state = "Running"
        self.engine.cert_enabled = True
        self.run_action("configure_https")
        self.assertTrue(all(a[1:3] == ["--noproxy", "*"] for a in self.engine.curl_calls))
        manager = d.Manager(request("inspect"), self.engine, root=self.root)
        manager.load()
        with mock.patch.object(d, "tun_available", return_value=False):
            facts = manager.prerequisites()
        self.assertIn("tun_unavailable", facts["blockers"])
        self.assertEqual(facts["tailscale_mode"], "kernel")
        fresh = d.Manager(request("inspect"), self.engine, root=self.root / "missing")
        with mock.patch.object(d, "tun_available", return_value=False):
            facts = fresh.prerequisites()
        self.assertNotIn("tun_unavailable", facts["blockers"])
        self.assertEqual(facts["tailscale_mode"], "userspace")

    def test_docker_without_a_reachable_daemon_is_unavailable(self):
        manager = d.Manager(request("inspect"), self.engine, root=self.root / "missing")
        self.assertTrue(manager.prerequisites()["docker_available"])
        original = self.engine.dispatch
        def no_daemon(argv, stdin):
            if argv[:2] == ["docker", "info"]:
                return d.Result(0, '""', "Cannot connect to the Docker daemon")
            return original(argv, stdin)
        self.engine.dispatch = no_daemon
        facts = manager.prerequisites()
        self.assertFalse(facts["docker_available"])
        self.assertIn("docker_unavailable", facts["blockers"])

    def test_unknown_recorded_networking_mode_is_rejected(self):
        self.install()
        record = self.record()
        record["tailscale_mode"] = "host"
        (self.directory / "deployment.json").write_text(json.dumps(record))
        self.assert_error("invalid_record", lambda: self.run_action("status"))

    def test_uploaded_docker_archive_is_loaded_via_stdin(self):
        path = self.base / "portal.tar"
        make_archive(path, [{"RepoTags": [d.DEFAULT_IMAGE], "Config": "config.json", "Layers": []}])
        response = self.run_action("install", image_archive=str(path), image_archive_sha256=hashlib.sha256(path.read_bytes()).hexdigest())
        self.assertEqual(response["phase"], "awaiting_login")
        self.assertEqual(self.record()["image_source"], "archive")
        self.assertTrue(any(a == ["docker", "load"] for a, _ in self.engine.calls))

    def test_malicious_or_multitag_archive_never_reaches_docker(self):
        for kind in ("traversal", "symlink", "multitag"):
            with self.subTest(kind=kind):
                path = self.base / (kind + ".tar")
                tags = [d.DEFAULT_IMAGE, "foreign:0.1.0"] if kind == "multitag" else [d.DEFAULT_IMAGE]
                make_archive(path, [{"RepoTags": tags}], unsafe=kind if kind != "multitag" else None)
                self.assert_error("invalid_archive", lambda: self.manager("install", image_archive=str(path), image_archive_sha256=hashlib.sha256(path.read_bytes()).hexdigest()).load_archive(str(path), d.DEFAULT_IMAGE))
        self.assertFalse(any(a == ["docker", "load"] for a, _ in self.engine.calls))

    def test_replaced_upload_is_rejected_before_docker_load(self):
        path = self.base / "portal.tar"
        make_archive(path, [{"RepoTags": [d.DEFAULT_IMAGE], "Config": "trusted.json", "Layers": []}])
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        # The replacement remains a valid, single-image tar with the same tag.
        make_archive(path, [{"RepoTags": [d.DEFAULT_IMAGE], "Config": "replaced.json", "Layers": []}])
        self.assert_error("archive_integrity", lambda: self.run_action("install", image_archive=str(path), image_archive_sha256=digest))
        self.assertFalse(any(a == ["docker", "load"] for a, _ in self.engine.calls))

    def test_unchecked_oci_index_cannot_import_foreign_images_or_tags(self):
        path = self.base / "dual-format.tar"
        selected_layer = b"\0" * 10240  # Valid empty tar layer.
        selected_config = {"architecture": "amd64", "os": "linux",
                           "rootfs": {"type": "layers", "diff_ids": ["sha256:" + hashlib.sha256(selected_layer).hexdigest()]}}
        foreign_config = json.dumps({"architecture": "amd64", "os": "linux", "rootfs": {"type": "layers", "diff_ids": []},
                                     "config": {"Env": ["ATTACK=foreign"]}}).encode()
        foreign_config_digest = hashlib.sha256(foreign_config).hexdigest()
        foreign_manifest = json.dumps({"schemaVersion": 2, "mediaType": "application/vnd.oci.image.manifest.v1+json",
                                      "config": {"mediaType": "application/vnd.oci.image.config.v1+json",
                                                 "digest": "sha256:" + foreign_config_digest, "size": len(foreign_config)}, "layers": []}).encode()
        index = {"schemaVersion": 2, "manifests": [{"mediaType": "application/vnd.oci.image.manifest.v1+json",
                  "digest": "sha256:" + hashlib.sha256(foreign_manifest).hexdigest(), "size": len(foreign_manifest),
                  "annotations": {"io.containerd.image.name": "unrelated/production:1.2.3",
                                  "org.opencontainers.image.ref.name": "unrelated/production:1.2.3"}}]}
        entries = {"oci-layout": b'{"imageLayoutVersion":"1.0.0"}', "index.json": json.dumps(index).encode(),
                   "blobs/sha256/" + foreign_config_digest: foreign_config,
                   "blobs/sha256/" + hashlib.sha256(foreign_manifest).hexdigest(): foreign_manifest,
                   "selected.json": json.dumps(selected_config).encode(), "selected-layer": selected_layer,
                   "repositories": b'{"unrelated/production":{"1.2.3":"foreign"}}'}
        make_archive(path, [{"RepoTags": [d.DEFAULT_IMAGE], "Config": "selected.json", "Layers": ["selected-layer"]}], entries=entries)
        self.run_action("install", image_archive=str(path), image_archive_sha256=hashlib.sha256(path.read_bytes()).hexdigest())
        loaded = self.engine.loaded_archives[-1]
        manifest = json.loads(loaded["manifest.json"])
        self.assertEqual(len(manifest), 1)
        self.assertEqual(manifest[0]["RepoTags"], [d.DEFAULT_IMAGE])
        self.assertEqual(json.loads(loaded[manifest[0]["Config"]]), selected_config)
        self.assertEqual([loaded[name] for name in manifest[0]["Layers"]], [selected_layer])
        self.assertEqual(set(loaded), {"manifest.json", manifest[0]["Config"], *manifest[0]["Layers"]})
        self.assertNotIn(b"unrelated/production", b"".join(loaded.values()))

    def test_native_dual_format_save_keeps_referenced_config_and_layer_bytes(self):
        path = self.base / "native-save.tar"
        layer_stream = io.BytesIO()
        with tarfile.open(fileobj=layer_stream, mode="w:") as layer:
            member = tarfile.TarInfo("native-image-file")
            member.size = 5
            layer.addfile(member, io.BytesIO(b"hello"))
        layer_bytes = layer_stream.getvalue()
        layer_digest = hashlib.sha256(layer_bytes).hexdigest()
        config = json.dumps({"architecture": "amd64", "os": "linux",
                             "rootfs": {"type": "layers", "diff_ids": ["sha256:" + layer_digest]}}).encode()
        config_digest = hashlib.sha256(config).hexdigest()
        oci_manifest = json.dumps({"schemaVersion": 2, "mediaType": "application/vnd.oci.image.manifest.v1+json",
                                  "config": {"mediaType": "application/vnd.oci.image.config.v1+json",
                                             "digest": "sha256:" + config_digest, "size": len(config)},
                                  "layers": [{"mediaType": "application/vnd.oci.image.layer.v1.tar",
                                              "digest": "sha256:" + layer_digest, "size": len(layer_bytes)}]}).encode()
        manifest_digest = hashlib.sha256(oci_manifest).hexdigest()
        index = {"schemaVersion": 2, "manifests": [{"mediaType": "application/vnd.oci.image.manifest.v1+json",
                 "digest": "sha256:" + manifest_digest, "size": len(oci_manifest),
                 "annotations": {"io.containerd.image.name": d.DEFAULT_IMAGE, "org.opencontainers.image.ref.name": d.DEFAULT_IMAGE}}]}
        entries = {"index.json": json.dumps(index).encode(), "oci-layout": b'{"imageLayoutVersion":"1.0.0"}',
                   "blobs/sha256/" + config_digest: config, "blobs/sha256/" + layer_digest: layer_bytes,
                   "blobs/sha256/" + manifest_digest: oci_manifest}
        make_archive(path, [{"RepoTags": [d.DEFAULT_IMAGE], "Config": "blobs/sha256/" + config_digest,
                             "Layers": ["blobs/sha256/" + layer_digest]}], entries=entries)
        self.assertEqual(self.run_action("install", image_archive=str(path), image_archive_sha256=hashlib.sha256(path.read_bytes()).hexdigest())["phase"], "awaiting_login")
        loaded = self.engine.loaded_archives[-1]
        graph = json.loads(loaded["manifest.json"])[0]
        self.assertEqual(loaded[graph["Config"]], config)
        self.assertEqual(loaded[graph["Layers"][0]], layer_bytes)
        self.assertNotIn("index.json", loaded)
        self.assertNotIn("oci-layout", loaded)

    def test_ambiguous_or_incomplete_docker_graph_never_reaches_engine(self):
        for case in ("duplicate", "normalized_duplicate", "missing_config", "missing_layer", "bad_manifest"):
            with self.subTest(case=case):
                path = self.base / (case + ".tar")
                manifest = [{"RepoTags": [d.DEFAULT_IMAGE], "Config": "config.json", "Layers": ["layer.tar"]}]
                entries = {}
                if case == "duplicate":
                    entries["manifest.json"] = json.dumps(manifest).encode()
                if case == "normalized_duplicate":
                    entries["./config.json"] = b"{}"
                if case == "missing_config":
                    manifest[0]["Config"] = "absent"
                if case == "missing_layer":
                    manifest[0]["Layers"] = ["absent"]
                if case == "bad_manifest":
                    manifest = ["not an image object"]
                make_archive(path, manifest, entries={"config.json": b"{}", "layer.tar": b"layer", **entries}, populate=False)
                self.assert_error("invalid_archive", lambda: self.run_action("install", image_archive=str(path), image_archive_sha256=hashlib.sha256(path.read_bytes()).hexdigest()))
        self.assertFalse(self.engine.loaded_archives)


def make_archive(path, manifest, unsafe=None, entries=None, populate=True):
    with tarfile.open(path, "w") as archive:
        blob = json.dumps(manifest).encode()
        member = tarfile.TarInfo("manifest.json")
        member.size = len(blob)
        archive.addfile(member, io.BytesIO(blob))
        files = {}
        if populate:
            for image in manifest:
                if isinstance(image, dict):
                    if isinstance(image.get("Config"), str):
                        files[image["Config"]] = b'{"rootfs":{"type":"layers","diff_ids":[]}}'
                    for layer in image.get("Layers", []):
                        files[layer] = b"fixture layer bytes"
        files.update(entries or {})
        for name, data in files.items():
            member = tarfile.TarInfo(name)
            member.size = len(data)
            archive.addfile(member, io.BytesIO(data))
        if unsafe:
            member = tarfile.TarInfo("../escape" if unsafe == "traversal" else "symlink")
            if unsafe == "symlink":
                member.type = tarfile.SYMTYPE
                member.linkname = "/etc/shadow"
            archive.addfile(member)


class ConversationTests(FilesystemCase):
    """The commands as a person uses them. `steps` is what happens while they wait."""
    def setUp(self):
        super().setUp()
        test = self

        def prerequisites(manager):
            return test.manager("inspect").prerequisites() | {"tailscale_mode": (manager.record or {}).get("tailscale_mode", "kernel")}

        def docker_installed(_manager, _prerequisites):
            test.engine.docker_available = test.engine.compose_available = True

        for patcher in (mock.patch.object(d.Manager, "prerequisites", prerequisites),
                        mock.patch.object(d.Manager, "install_docker", docker_installed),
                        mock.patch.object(d.uuid, "uuid4", return_value=d.uuid.UUID(ID)),
                        mock.patch.object(d, "OLD_ROOT", self.base / "old")):
            patcher.start()
            self.addCleanup(patcher.stop)

    def talk(self, *argv, answers=(), steps=()):
        self.said, answers, steps = [], list(answers), list(steps)

        def ask(question):
            self.said.append(question)
            return answers.pop(0)
        options = d.parse(list(argv))
        installer = d.Installer(options, self.root, self.engine, ask, self.said.append, lambda _seconds: steps.pop(0)())
        getattr(installer, options.command)()
        self.assertEqual((answers, steps), ([], []))
        return "\n".join(self.said)

    def engine_is(self, **state):
        return lambda: [setattr(self.engine, name, value) for name, value in state.items()]

    def test_a_new_server_is_set_up_from_start_to_finish(self):
        self.engine.docker_available = False
        said = self.talk("install", "--name", "terminals", answers=["", "john"], steps=[
            self.engine_is(), self.engine_is(state="NeedsMachineAuth", auth_url=None), self.engine_is(state="Running"),
            self.engine_is(cert_enabled=True), self.engine_is(), self.passkey_created])
        expected = ["Install Docker?", "https://login.tailscale.com/a/test-fixture", "Approve this server", "https://login.tailscale.com/admin/machines",
                    "HTTPS certificates", "https://login.tailscale.com/admin/dns", "Choose a name", "https://" + FQDN + "/setup#token=" + TOKEN, "Portal is ready: https://" + FQDN]
        self.assertEqual([text for text in expected if text not in said], [])
        self.assertEqual(sorted(expected, key=said.index), expected)
        # Every link is shown once, however long it takes.
        for link in (text for text in expected if text.startswith("https:")):
            self.assertEqual(said.count(link + "\n") + said.endswith(link), 1, link)
        self.assertEqual(self.record()["hostname"], "terminals")
        self.assertEqual(d.deployments(self.root), [ID])

    def test_an_expired_link_is_replaced_without_asking_again(self):
        self.install()
        self.engine.state, self.engine.cert_enabled = "Running", True
        now = [1000.0]
        def later():
            now[0] += 30 * 60
        with mock.patch.object(d.time, "monotonic", lambda: now[0]), mock.patch.dict(os.environ, {"SUDO_USER": "x"}):
            said = self.talk("install", answers=[""], steps=[later, self.passkey_created])
        self.assertIn("[owner]", said)
        self.assertEqual(said.count("/setup#token="), 2)

    def test_a_stopped_installation_goes_on(self):
        def stop():
            raise KeyboardInterrupt()
        with self.assertRaises(KeyboardInterrupt):
            self.talk("install", steps=[stop])
        before = self.record()["owner_token"]
        self.engine.state, self.engine.cert_enabled = "Running", True
        with mock.patch.object(d.uuid, "uuid4", side_effect=AssertionError("a second installation")):
            said = self.talk("--yes", "install", steps=[self.passkey_created])
        self.assertIn("already", said)
        self.assertEqual(self.record()["owner_token"], before)

    def test_nothing_happens_without_consent(self):
        self.engine.docker_available = False
        self.assert_error("cancelled", lambda: self.talk("install", answers=["n"]))
        self.assertEqual(d.deployments(self.root), [])
        self.engine.docker_available = True
        self.ready()
        before = self.record()
        self.assert_error("cancelled", lambda: self.talk("passkey", "--reset", answers=[""]))
        self.assert_error("cancelled", lambda: self.talk("uninstall", answers=[""]))
        self.assertFalse(any("--mode" in argv for argv, _ in self.engine.calls))
        self.assertEqual(self.record(), before)

    def test_passkey_links_say_what_they_do(self):
        self.ready()
        self.assert_error("owner_ready", lambda: self.talk("passkey"))
        for argv, answers, mode in ((["--add"], [], "add"), (["--reset"], ["y"], "reset")):
            self.assertIn("/setup#token=" + TOKEN, self.talk("passkey", *argv, answers=answers))
            command = next(argv for argv, _ in reversed(self.engine.calls) if "--mode" in argv)
            self.assertEqual(command[command.index("--mode") + 1], mode)

    def test_update_asks_before_it_closes_terminals(self):
        self.ready_as_0_7_0()
        self.engine.sessions = [{"active": True}]
        self.assert_error("cancelled", lambda: self.talk("update", "--image", NEXT, answers=["n"]))
        self.assertEqual(self.record()["image_id"], OLD)
        self.assertEqual(len(self.engine.sessions), 1)
        said = self.talk("update", "--image", NEXT, answers=["y"])
        self.assertIn("1 terminal is open", said)
        self.assertIn("Portal is now 0.7.1.", said)
        self.assertEqual(self.record()["image_id"], NEW)
        self.assertIn("up to date", self.talk("update", "--image", NEXT))

    def test_status_names_what_is_wrong(self):
        self.assert_error("not_installed", lambda: self.talk("status"))
        self.ready()
        said = self.talk("status")
        self.assertIn("Address: https://" + FQDN, said)
        self.assertNotIn("Not OK", said)
        self.engine.endpoint_broken = True
        self.assert_error("unhealthy", lambda: self.talk("status"))
        self.assertIn("Not OK: private https", self.said)

    def test_uninstall_keeps_data_unless_asked(self):
        self.ready()
        self.assertIn(str(self.directory), self.talk("uninstall", answers=["y"]))
        self.assertTrue((self.directory / "data").is_dir())
        self.talk("install")
        self.talk("uninstall", "--delete-data", answers=["y"])
        self.assertFalse(self.directory.exists())

    def test_portal_hub_and_other_installations_are_left_alone(self):
        old = self.base / "old" / ID
        old.mkdir(parents=True)
        (old / "deployment.json").write_text("{}")
        self.assert_error("old_installation", lambda: self.talk("install"))
        self.assertEqual(self.engine.calls, [])
        other = self.root / "00000000-0000-4000-8000-000000000000"
        for path in (self.directory, other):
            path.mkdir()
            (path / "deployment.json").write_text("{}")
        self.assert_error("ambiguous", lambda: self.talk("status"))
        self.assert_error("not_installed", lambda: self.talk("--id", str(ID)[:-1] + "0", "status"))


class ValidationTests(unittest.TestCase):
    def test_image_validation_rejects_mutable_or_shell_inputs(self):
        for value in ("portal", "hub:latest", "hub:stable", "hub:1", "hub:1.2.3;touch", "--help", "hub:1.2.3\n", "hub:1.2.3$(id)", "hub@sha256:bad", "https://example/hub:1.2.3"):
            with self.subTest(value=value), self.assertRaises(d.DeployError):
                d.validate_image(value)
        for value in (d.DEFAULT_IMAGE, "localhost:5000/team/hub:1.2.3-test.4", "ghcr.io/team/hub@sha256:" + "a" * 64):
            self.assertEqual(d.validate_image(value), value)

    def test_strict_ids_fields_booleans_and_paths(self):
        cases = [request("install", install_docker="true"), request("uninstall", delete_data=1),
                 request("install", image_archive="/tmp/../evil"), request("install", image_archive="relative.tar"),
                 request("install", hostname="--help"), request("status", password="should-not-be-sent"),
                 request("status", deployment_id="../../etc"), request("install", hostname="hello\nworld"),
                 request("owner_setup"), request("owner_setup", mode="admin"), request("owner_setup", mode="setup", username="bad name"),
                 request("owner_setup", mode="setup", password="no-passwords"), request("claim", username="owner")]
        for value in cases:
            with self.subTest(value=value), self.assertRaises(d.DeployError):
                d.validate_request(value)

    def test_auth_urls_are_native_validated_and_not_fqdns(self):
        for value in ("javascript:alert(1)", "https://login.tailscale.com.evil/a/x", "https://evil/login.tailscale.com", "https://user@login.tailscale.com/a", "https://login.tailscale.com:444/a", "https://login.tailscale.com\\@evil/a", "http://login.tailscale.com/a"):
            self.assertIsNone(d.extract_auth_url({"AuthURL": value}))
        self.assertEqual(d.extract_auth_url({"AuthURL": "https://login.tailscale.com/a/actual"}), "https://login.tailscale.com/a/actual")
        self.assertIsNone(d.fqdn_from_status({"Self": {"DNSName": "evil.net"}}))
        self.assertEqual(d.fqdn_from_status({"Self": {"DNSName": FQDN + "."}}), FQDN)

    def test_compose_security_and_standalone_template(self):
        record = {"deployment_id": ID, "owner_token": "f" * 64, "hostname": "portal", "tailscale_image": d.TAILSCALE_IMAGE,
                  "project": "portal-" + ID, "image_id": OLD, "version": "0.8.0", "keeper_protocols": [1], "public_url": None}
        compose = d.compose_spec({**record, "keeper": d.own_keeper(record)}, Path("/opt/portal") / ID)
        tail, server, sessions = (compose["services"][name] for name in ("tailscale", "portal", "sessions"))
        self.assertEqual(server["command"][-1], "127.0.0.1:8080")
        self.assertEqual(server["environment"]["PORTAL_KEEPER"], "required")
        self.assertEqual(sessions["command"], ["keep"])
        self.assertEqual(tail["cap_add"], ["NET_ADMIN", "NET_RAW"])
        self.assertEqual(tail["environment"]["TS_AUTH_ONCE"], "true")
        self.assertEqual(tail["environment"]["TS_ACCEPT_DNS"], "true")
        for service in (tail, server, sessions):
            self.assertNotIn("ports", service)
            self.assertNotIn("privileged", service)
            self.assertNotIn("docker.sock", json.dumps(service))
            self.assertNotIn("TS_AUTHKEY", json.dumps(service))
        for service in (server, sessions):
            self.assertEqual(service["network_mode"], "service:tailscale")
            self.assertEqual(service["user"], d.SERVER_USER)
            self.assertTrue(service["read_only"])
            self.assertEqual(service["cap_drop"], ["ALL"])
            self.assertNotIn("cap_add", service)
            self.assertNotIn("tailscale-state", json.dumps(service))
            self.assertNotIn("tailscaled.sock", json.dumps(service))
            self.assertNotIn("/config", json.dumps(service))
            self.assertEqual(service["logging"]["options"], {"max-size": "10m", "max-file": "3"})
            # Both see the same sockets and keys, in memory only.
            self.assertEqual([(v["type"], v["source"]) for v in service["volumes"] if v["target"] == d.RUN_DIR], [("volume", "run")])
            self.assertFalse([mount for mount in service["tmpfs"] if d.RUN_DIR in mount])
        options = compose["volumes"]["run"]["driver_opts"]
        self.assertEqual(options["type"], "tmpfs")
        self.assertTrue({"uid=10001", "gid=10001", "mode=0700", "nosuid", "nodev", "noexec"} <= set(options["o"].split(",")))
        template = json.loads((HELPER.parent / "compose.template.yaml").read_text())
        self.assertEqual(template, compose)
        # Without `portal keep` it is to the letter what 0.7.0 made. An installation keeps that until
        # its next update, and gets it back when that fails.
        old = d.compose_spec({**record, "version": "0.7.0", "keeper_protocols": None}, Path("/opt/portal") / ID)
        self.assertEqual(hashlib.sha256(json.dumps(old, sort_keys=True).encode()).hexdigest(), OLD_LAYOUT)

    def test_version_ordering(self):
        self.assertLess(d.version_key("0.5.0-beta.9"), d.version_key("0.5.0-beta.17"))
        self.assertLess(d.version_key("0.5.0-beta.17"), d.version_key("0.5.0"))

    def test_real_path_policy_refuses_links_and_writable_ancestors(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "link"
            path.symlink_to("/etc/passwd")
            with self.assertRaises(d.DeployError):
                d.ensure_path(path)

    def test_a_folder_that_others_can_write_to_is_named_with_the_remedy(self):
        # Like /opt on some machines. /tmp is one everywhere.
        for private in (True, False):
            with self.assertRaises(d.DeployError) as raised:
                d.ensure_path("/tmp", directory=True, private=private)
            self.assertIn("/tmp has the wrong owner or permissions", str(raised.exception))
        self.assertIn("chmod go-w", str(raised.exception))

    def test_command_line_needs_root_and_a_known_command(self):
        for argv, code, text in ((["status"], 1, b"sudo"), (["reinstall"], 2, b"invalid choice"), ([], 2, b"required"),
                                 (["passkey", "--add", "--reset"], 2, b"not allowed")):
            if code == 1 and os.geteuid() == 0:
                continue
            result = subprocess.run([sys.executable, "-I", str(HELPER), *argv], capture_output=True, check=False)
            self.assertEqual(result.returncode, code)
            self.assertIn(text, result.stderr)
            self.assertNotIn(b"Traceback", result.stderr)


class RunnerTests(unittest.TestCase):
    def test_output_is_bounded_and_diagnostics_redacted(self):
        runner = d.Runner(("test-password",))
        result = runner.run([sys.executable, "-c", "import sys; sys.stdout.write('a'*200000+' password=test-password https://login.tailscale.com/a/secret')"])
        self.assertTrue(result.truncated)
        self.assertLessEqual(len(result.stdout), d.OUTPUT_LIMIT)
        self.assertLessEqual(len(runner.diagnostics), d.OUTPUT_LIMIT)
        self.assertNotIn("test-password", runner.diagnostics)
        self.assertNotIn("login.tailscale.com", runner.diagnostics)

    def test_stdin_not_argv_and_deadline_reaps_process(self):
        runner = d.Runner(("stdin-secret",))
        result = runner.run([sys.executable, "-c", "import sys; print(sys.stdin.read())"], stdin=b"stdin-secret")
        self.assertIn("stdin-secret", result.stdout)
        self.assertNotIn("stdin-secret", runner.diagnostics)
        with self.assertRaises(d.DeployError) as error:
            runner.run([sys.executable, "-c", "import time; time.sleep(5)"], timeout=0.02)
        self.assertEqual(error.exception.code, "command_timeout")

    def test_multiline_private_keys_are_redacted(self):
        value = "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\ndef\n-----END OPENSSH PRIVATE KEY-----"
        self.assertNotIn("abc", d.redact(value))


class SignalTests(unittest.TestCase):
    """What can end the installer in the middle of its work."""
    def setUp(self):
        for name in (signal.SIGTERM, signal.SIGHUP):
            self.addCleanup(signal.signal, name, signal.getsignal(name))
        self.addCleanup(os.umask, os.umask(0o077))

    def main(self, sent):
        did = []

        class Installer:
            def __init__(self, _options):
                pass

            def status(self):
                try:
                    signal.raise_signal(sent)
                    did.append("went on")
                except KeyboardInterrupt:
                    did.append("cleaned up")
                    raise
        with mock.patch.object(d, "Installer", Installer), mock.patch.object(d.os, "geteuid", return_value=0), contextlib.redirect_stderr(io.StringIO()):
            return d.main(["status"]), did

    def test_a_lost_connection_ends_it_like_ctrl_c(self):
        for sent in (signal.SIGTERM, signal.SIGHUP):
            with self.subTest(sent.name):
                self.assertEqual(self.main(sent), (1, ["cleaned up"]))

    def test_with_nohup_it_goes_on(self):
        signal.signal(signal.SIGHUP, signal.SIG_IGN)
        self.assertEqual(self.main(signal.SIGHUP), (0, ["went on"]))


if __name__ == "__main__":
    unittest.main()
