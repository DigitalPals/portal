"""Terminals stay open while the installer replaces Portal: the container `sessions` and what may touch it."""
import copy
import json
import os
from pathlib import Path
import socket
import tarfile
from unittest import mock

import test_installer
from test_installer import FQDN, ID, NEW, NEXT, OLD, d, image

NEWER_TAILSCALE = "tailscale/tailscale:v1.106.0@sha256:" + "9" * 64
OLDER_TAILSCALE = "tailscale/tailscale:v1.98.3@sha256:" + "8" * 64
LOG = "00000000-0000-0000-0000-000000000001.typescript"


class TerminalCase(test_installer.FilesystemCase):
    def setUp(self):
        super().setUp()
        self.data = self.directory / "data"
        self.serve = self.directory / "serve" / "serve.json"

    def ready(self, terminals=0):
        result = super().ready()
        for folder, name, text in (("", "portal.db", "before"), ("logs", LOG, "a terminal"), ("ssh", "known_hosts", "host")):
            (self.data / folder).mkdir(mode=0o700, exist_ok=True)
            (self.data / folder / name).write_text(text)
        self.terminals(terminals)
        self.before = self.ids()
        return result

    def commands(self, since=0):
        return [argv for argv, _ in self.engine.calls[since:]]

    def assert_only_portal_was_replaced(self, image_id):
        after = self.ids()
        self.assertEqual({name for name in after if after[name] != self.before[name]}, {"portal"})
        self.assertEqual(self.engine.containers["portal"]["Image"], image_id)
        self.assertTrue(all(value["State"]["Running"] for value in self.engine.containers.values()))
        self.assertNotIn("operation", self.record())
        self.assertEqual(self.run_action("status")["phase"], "ready")

    def assert_everything_was_replaced(self, image_id):
        after = self.ids()
        self.assertEqual({name for name in after if after[name] == self.before.get(name)}, set())
        for name in ("portal", "sessions"):
            self.assertEqual(self.engine.containers[name]["Image"], image_id)
        self.assertEqual(self.record()["keeper"]["image_id"], image_id)
        self.assertEqual(self.run_action("status")["phase"], "ready")


class UpdateTests(TerminalCase):
    def test_a_new_installation_keeps_terminals_in_a_container_of_their_own(self):
        self.ready()
        self.assertEqual(set(self.engine.containers), {"tailscale", "sessions", "portal"})
        self.assertEqual(self.record()["keeper"], {"image_id": OLD, "version": d.MIN_VERSION, "protocols": [1]})
        self.assertEqual(self.engine.volume["Name"], "portal-" + ID + "_run")
        self.assertEqual(self.engine.volume["Options"]["type"], "tmpfs")
        self.assertEqual(self.engine.volume["Labels"][d.LABEL + "owner"], self.record()["owner_token"])

    def test_an_image_without_portal_keep_still_gets_two_containers(self):
        self.ready_as_0_7_0()
        self.assertIsNone(self.record()["keeper"])
        self.assertIsNone(self.engine.volume)
        status = self.run_action("status")["data"]
        self.assertIsNone(status["sessions_version"])
        self.assertFalse(status["sessions_behind"])

    def test_an_update_leaves_open_terminals_alone(self):
        self.ready(terminals=3)
        inode = self.data.stat().st_ino
        result = self.run_action("update", image=NEXT)
        self.assertEqual(result["data"]["version"], "0.7.1")
        self.assertEqual(result["data"]["active_sessions"], 3)
        self.assertEqual((result["data"]["sessions_version"], result["data"]["sessions_behind"]), (d.MIN_VERSION, True))
        self.assert_only_portal_was_replaced(NEW)
        self.assertEqual(self.data.stat().st_ino, inode)
        self.assertEqual(self.record()["keeper"]["image_id"], OLD)
        self.assertEqual(self.engine.config()["services"]["sessions"]["image"], OLD)
        self.assertTrue(json.loads(self.serve.read_text()))
        with tarfile.open(self.record()["pre_update_backup"]) as archive:
            self.assertEqual(archive.extractfile("data/logs/" + LOG).read(), b"a terminal")
            self.assertIn("tailscale-state", archive.getnames())

        # Again, and the same version: what keeps the terminals can wait.
        since = len(self.engine.calls)
        self.assertEqual(self.run_action("update", image=NEXT)["data"]["active_sessions"], 3)
        self.assertEqual(self.run_action("install")["data"]["active_sessions"], 3)
        self.assertFalse([argv for argv in self.commands(since) if "stop" in argv or "up" in argv])

        # They have ended. The next update makes everything new, without another version to install.
        self.terminals(0)
        self.before = self.ids()
        result = self.run_action("update", image=NEXT)
        self.assertFalse(result["data"]["sessions_behind"])
        self.assert_everything_was_replaced(NEW)
        since = len(self.engine.calls)
        self.run_action("update", image=NEXT)
        self.assertFalse([argv for argv in self.commands(since) if "stop" in argv or "up" in argv])

    def test_an_update_without_terminals_replaces_everything(self):
        self.ready()
        self.run_action("update", image=NEXT)
        self.assert_everything_was_replaced(NEW)

    def test_installing_again_also_takes_the_terminals_along_when_none_is_open(self):
        self.ready(terminals=1)
        self.run_action("update", image=NEXT)
        self.terminals(0)
        self.before = self.ids()
        self.assertFalse(self.run_action("install")["data"]["sessions_behind"])
        self.assert_everything_was_replaced(NEW)

    def test_terminals_stay_when_they_cannot_be_counted(self):
        self.ready(terminals=1)
        self.engine.session_unknown = True
        self.run_action("update", image=NEXT)
        self.engine.session_unknown = False
        self.assertEqual(len(self.engine.sessions), 1)
        self.assert_only_portal_was_replaced(NEW)

    def test_a_new_protocol_ends_terminals_only_with_consent(self):
        self.engine.images[NEXT] = image(NEW, "0.7.1", "2")
        self.ready(terminals=1)
        self.assert_error("active_sessions", lambda: self.run_action("update", image=NEXT))
        self.assertEqual(self.ids(), self.before)
        self.assertEqual(self.run_action("status")["phase"], "ready")
        self.run_action("update", image=NEXT, allow_session_interruptions=True)
        self.assertEqual(self.engine.sessions, [])
        self.assert_everything_was_replaced(NEW)
        self.assertEqual(self.record()["keeper"]["protocols"], [2])

    def test_a_version_that_also_knows_the_old_protocol_keeps_them(self):
        self.engine.images[NEXT] = image(NEW, "0.7.1", "1 2")
        self.ready(terminals=1)
        self.run_action("update", image=NEXT)
        self.assert_only_portal_was_replaced(NEW)
        self.assertEqual(self.record()["keeper"]["protocols"], [1])

    def test_another_tailscale_ends_terminals_only_with_consent(self):
        self.ready(terminals=1)
        self.engine.images[NEWER_TAILSCALE] = {"Id": "sha256:" + "9" * 64}
        with mock.patch.object(d, "TAILSCALE_IMAGE", NEWER_TAILSCALE):
            self.assert_error("active_sessions", lambda: self.run_action("update", image=NEXT))
            self.assertEqual(self.ids(), self.before)
            self.terminals(0)
            self.run_action("update", image=NEXT)
            self.assert_everything_was_replaced(NEW)
            self.assertEqual(self.engine.containers["tailscale"]["Image"], NEWER_TAILSCALE)
        # Another installer, with an older one, keeps it as it is.
        self.terminals(1)
        self.before = self.ids()
        self.engine.images["ghcr.io/digitalpals/portal:0.7.2"] = image("sha256:" + "4" * 64, "0.7.2")
        with mock.patch.object(d, "TAILSCALE_IMAGE", OLDER_TAILSCALE):
            self.run_action("update", image="ghcr.io/digitalpals/portal:0.7.2")
            self.assertEqual(self.record()["tailscale_image"], NEWER_TAILSCALE)
            self.assert_only_portal_was_replaced("sha256:" + "4" * 64)

    def test_a_missing_tailscale_image_stops_the_update_before_it_starts(self):
        self.ready()
        self.engine.offline = True
        with mock.patch.object(d, "TAILSCALE_IMAGE", NEWER_TAILSCALE):
            self.assert_error("command_failed", lambda: self.run_action("update", image=NEXT))
        self.assertEqual(self.ids(), self.before)
        self.assertNotIn("operation", self.record())

    def test_other_settings_of_tailscale_end_terminals_only_with_consent(self):
        self.ready(terminals=1)
        original = d.compose_spec

        def changed(record, directory):
            spec = original(record, directory)
            spec["services"]["tailscale"]["labels"][d.LABEL + "settings"] = "other"
            return spec
        with mock.patch.object(d, "compose_spec", changed):
            self.assert_error("active_sessions", lambda: self.run_action("update", image=NEXT))
        self.assertEqual(self.ids(), self.before)

    def test_https_is_closed_before_the_new_version_starts(self):
        self.ready(terminals=1)
        opened = json.loads(self.serve.read_text())
        self.engine.serve_lag = 3
        up = self.engine.up

        def start(args):
            self.assertEqual(self.engine.serving, {})
            up(args)
        with mock.patch.object(self.engine, "up", start), mock.patch.object(d.time, "sleep") as sleep:
            self.run_action("update", image=NEXT)
        self.assertGreaterEqual(sleep.call_count, 3)
        self.assert_only_portal_was_replaced(NEW)
        self.assertEqual(json.loads(self.serve.read_text()), opened)

    def test_nothing_happens_when_tailscale_does_not_close_https(self):
        self.ready(terminals=1)
        opened, self.engine.serve_lag = self.serve.read_text(), None
        with mock.patch.object(d.time, "monotonic", side_effect=range(1000)), mock.patch.object(d.time, "sleep"):
            self.assert_error("https_not_closed", lambda: self.run_action("update", image=NEXT))
        self.assertEqual(self.ids(), self.before)
        self.assertEqual(self.serve.read_text(), opened)
        self.assertNotIn("operation", self.record())

    def test_an_update_that_is_broken_off_once_https_is_closed_is_put_right_by_the_next_one(self):
        self.ready(terminals=1)
        opened = self.serve.read_text()
        manager = self.manager("update", image=NEXT)
        manager.stop = mock.Mock(side_effect=KeyboardInterrupt)
        with self.assertRaises(KeyboardInterrupt):
            manager.execute()
        self.assertEqual(json.loads(self.serve.read_text()), {})
        self.assertEqual(self.record()["operation"]["kind"], "update")
        self.assertEqual(self.ids(), self.before)
        self.run_action("update", image=NEXT)
        self.assertEqual(json.loads(self.serve.read_text()), json.loads(opened))
        self.assertNotIn("operation", self.record())
        self.assertEqual(self.record()["image_id"], NEW)

    def test_https_opens_again_when_the_update_is_broken_off_while_it_closes(self):
        self.ready(terminals=1)
        opened = self.serve.read_text()
        # In the last moment of it.
        manager = self.manager("update", image=NEXT)
        close = manager.close_https

        def closed():
            close()
            raise KeyboardInterrupt
        manager.close_https = closed
        with self.assertRaises(KeyboardInterrupt):
            manager.execute()
        self.assertEqual(self.serve.read_text(), opened)
        self.assertNotIn("operation", self.record())
        for broken in (KeyboardInterrupt(), d.DeployError("command_timeout", "Command exceeded its deadline: docker")):
            manager = self.manager("update", image=NEXT)
            tailscale = manager.tailscale

            def hangs(*args, **kwargs):
                if args[:2] == ("serve", "status") and json.loads(self.serve.read_text()) == {}:
                    raise broken
                return tailscale(*args, **kwargs)
            manager.tailscale = hangs
            with self.subTest(type(broken).__name__), self.assertRaises(type(broken)):
                manager.execute()
            self.assertEqual(self.serve.read_text(), opened)
            self.assertEqual(self.ids(), self.before)
            self.assertNotIn("operation", self.record())

    def test_a_setup_that_is_not_finished_updates_too(self):
        self.install()
        self.before = self.ids()
        self.terminals(1)
        self.run_action("update", image=NEXT)
        self.assertEqual({name for name in self.before if self.ids()[name] != self.before[name]}, {"portal"})
        self.assertEqual(json.loads(self.serve.read_text()), {})

    def test_an_installation_of_0_7_0_gets_its_third_container_with_the_update(self):
        self.ready_as_0_7_0()
        record = self.record()
        # As 0.7.0 wrote it.
        for name in ("keeper", "keeper_protocols"):
            del record[name]
        d.atomic_json(self.directory / "deployment.json", record)
        self.assertEqual(self.run_action("status")["phase"], "ready")
        self.assertEqual(self.run_action("install")["phase"], "ready")
        self.before = self.ids()
        self.terminals(2)
        self.assert_error("active_sessions", lambda: self.run_action("update", image=NEXT))
        self.assertEqual(self.ids(), self.before)
        self.run_action("update", image=NEXT, allow_session_interruptions=True)
        self.assertEqual(set(self.ids()), {"tailscale", "sessions", "portal"})
        self.assert_everything_was_replaced(NEW)

    def test_a_failed_first_update_goes_back_to_two_containers(self):
        self.ready_as_0_7_0()
        (self.data / "portal.db").write_text("before")
        self.engine.keeper_broken = True
        with mock.patch.object(d.time, "monotonic", side_effect=range(10000)), mock.patch.object(d.time, "sleep"):
            self.assert_error("update_rolled_back", lambda: self.run_action("update", image=NEXT))
        self.assertEqual(set(self.engine.containers), {"tailscale", "portal"})
        self.assertEqual(self.engine.containers["portal"]["Image"], OLD)
        self.assertNotIn("PORTAL_KEEPER=required", self.engine.containers["portal"]["Config"]["Env"])
        self.assertIsNone(self.record()["keeper"])
        self.assertEqual(self.run_action("status")["phase"], "ready")
        # Its volume is ours, so it is no obstacle later.
        self.engine.keeper_broken = False
        self.run_action("update", image=NEXT)
        self.assertEqual(set(self.engine.containers), {"tailscale", "sessions", "portal"})
        self.run_action("uninstall")
        self.assertIsNone(self.engine.volume)


class WayBackTests(TerminalCase):
    """An update that fails next to open terminals."""
    def candidate(self, fails):
        """An update in which the new version changes the data, and then this happens."""
        manager = self.manager("update", image=NEXT)
        original = manager.start

        def start(recreate=False, everything=False):
            if manager.record["image_id"] == NEW:
                (self.data / "portal.db").write_text("migrated")
                (self.data / "portal.db-journal").write_text("half")
                (self.data / "new").mkdir()
                (self.data / "ssh" / "known_hosts").unlink()
                with (self.data / "logs" / LOG).open("a") as log:
                    log.write(" that goes on")
                (self.data / "logs" / "old.typescript").unlink()
                fails()
            original(recreate, everything)
        manager.start = start
        return manager

    def ready(self, terminals=1):
        super().ready(terminals)
        (self.data / "logs" / "old.typescript").write_text("an old one")

    def assert_data_is_back(self):
        self.assertEqual((self.data / "portal.db").read_text(), "before")
        self.assertEqual((self.data / "ssh" / "known_hosts").read_text(), "host")
        self.assertEqual(sorted(path.name for path in self.data.iterdir()), ["logs", "portal.db", "ssh"])
        # The log of a terminal goes on. One that the new version removed is there again.
        self.assertEqual((self.data / "logs" / LOG).read_text(), "a terminal that goes on")
        self.assertEqual((self.data / "logs" / "old.typescript").read_text(), "an old one")

    def test_the_way_back_leaves_terminals_and_their_logs_alone(self):
        self.ready()
        inodes = [path.stat().st_ino for path in (self.data, self.data / "logs", self.data / "logs" / LOG)]
        self.assert_error("update_rolled_back", self.candidate(lambda: d.fail("server_not_ready", "bad migration")).execute)
        self.assert_data_is_back()
        self.assertEqual([path.stat().st_ino for path in (self.data, self.data / "logs", self.data / "logs" / LOG)], inodes)
        self.assertEqual(len(self.engine.sessions), 1)
        self.assert_only_portal_was_replaced(OLD)
        self.assertTrue(json.loads(self.serve.read_text()))

    def test_an_interrupted_update_is_undone_without_ending_terminals(self):
        def stop():
            raise KeyboardInterrupt()
        for boundary in ("before_restore", "half_way", "restored", "committed"):
            with self.subTest(boundary=boundary):
                if self.directory.exists():
                    self.run_action("uninstall", delete_data=True, allow_session_interruptions=True)
                self.ready()
                with self.assertRaises(KeyboardInterrupt):
                    self.candidate(stop).execute()
                self.assertEqual(self.run_action("status")["data"]["recovery_required"], True)
                recovery = self.manager("install")
                put_back, save = recovery.put_back, recovery.save

                def interrupted(restored, current):
                    if boundary == "before_restore":
                        stop()
                    if boundary == "half_way":
                        (current / "portal.db").unlink()
                        stop()
                    put_back(restored, current)
                    if boundary == "restored":
                        stop()

                def saved():
                    save()
                    if boundary == "committed" and recovery.record["operation"]["phase"] == "rollback_committed":
                        stop()
                recovery.put_back, recovery.save = interrupted, saved
                with self.assertRaises(KeyboardInterrupt):
                    recovery.execute()
                self.assertFalse(self.engine.containers["portal"]["State"]["Running"])
                self.assertEqual(json.loads(self.serve.read_text()), {})
                self.assertEqual(self.run_action("install")["phase"], "ready")
                self.assert_data_is_back()
                self.assertEqual(len(self.engine.sessions), 1)
                self.assert_only_portal_was_replaced(OLD)

    def test_an_interrupted_update_after_a_restart_of_the_server(self):
        def stop():
            raise KeyboardInterrupt()
        for running in (True, False):
            with self.subTest(running=running):
                if self.directory.exists():
                    self.run_action("uninstall", delete_data=True, allow_session_interruptions=True)
                self.ready()
                with self.assertRaises(KeyboardInterrupt):
                    self.candidate(stop).execute()
                # The terminals are gone with the reboot. Docker may have started the containers again.
                self.engine.end(*self.engine.containers)
                for value in self.engine.containers.values():
                    value["State"]["Running"] = running
                self.assertEqual(self.run_action("install")["phase"], "ready")
                self.assertEqual((self.data / "portal.db").read_text(), "before")
                self.assertEqual(self.record()["image_id"], OLD)
                self.assertEqual({value["Image"] for name, value in self.engine.containers.items() if name != "tailscale"}, {OLD})

    def test_a_published_version_stays_and_so_do_the_terminals(self):
        self.ready()
        manager = self.manager("update", image=NEXT)

        def stop():
            raise KeyboardInterrupt()
        manager.wait_update_https = stop
        with self.assertRaises(KeyboardInterrupt):
            manager.execute()
        self.assertEqual(self.record()["operation"]["phase"], "update_committed")
        (self.data / "portal.db").write_text("saved by a browser")
        self.assertEqual(self.run_action("install")["phase"], "ready")
        self.assertEqual((self.data / "portal.db").read_text(), "saved by a browser")
        self.assertEqual(len(self.engine.sessions), 1)
        self.assert_only_portal_was_replaced(NEW)

    def test_a_link_in_place_of_the_logs_leads_nowhere(self):
        self.ready()
        outside = self.base / "outside"
        outside.mkdir()

        def swap():
            logs = self.data / "logs"
            logs.rename(self.data / "moved")
            logs.symlink_to(outside)
            d.fail("server_not_ready", "bad migration")
        self.assert_error("update_rolled_back", self.candidate(swap).execute)
        self.assertEqual(list(outside.iterdir()), [])
        self.assertFalse((self.data / "logs").is_symlink())
        self.assertEqual((self.data / "logs" / "old.typescript").read_text(), "an old one")


class MaintenanceTests(TerminalCase):
    def test_a_backup_does_not_end_terminals(self):
        self.ready(terminals=2)
        path = Path(self.run_action("backup")["data"]["backup_path"])
        self.assertEqual(self.ids(), self.before)
        self.assertEqual(len(self.engine.sessions), 2)
        self.assertEqual(self.run_action("status")["phase"], "ready")
        stopped = [argv[4:] for argv in self.commands() if argv[:2] == ["docker", "stop"]]
        self.assertEqual(stopped, [[self.before["portal"]]])
        with tarfile.open(path) as archive:
            self.assertEqual(archive.extractfile("data/portal.db").read(), b"before")
            self.assertEqual(archive.getmember("data/portal.db").mode & 0o777, (self.data / "portal.db").stat().st_mode & 0o777)

    def test_a_cancelled_backup_starts_only_what_it_stopped(self):
        self.ready(terminals=1)
        manager = self.manager("backup")
        manager.create_snapshot = manager.resume_services = mock.Mock(side_effect=KeyboardInterrupt())
        with self.assertRaises(KeyboardInterrupt):
            manager.execute()
        self.assertFalse(self.engine.containers["portal"]["State"]["Running"])
        self.run_action("install")
        self.assertEqual(self.ids(), self.before)
        self.assertEqual(self.run_action("status")["phase"], "ready")
        self.assertEqual(len(self.engine.sessions), 1)

    def test_a_backup_copes_with_files_that_change_meanwhile(self):
        self.ready(terminals=1)
        logs = self.data / "logs"
        for name, text in (("grows", "1234"), ("shrinks", "12345678"), ("vanishes", "1"), ("link", "")):
            (logs / name).write_text(text)
        endpoint = socket.socket(socket.AF_UNIX)
        self.addCleanup(endpoint.close)
        with mock.patch.object(os, "getcwd"):
            folder = os.open(logs, os.O_RDONLY)
            self.addCleanup(os.close, folder)
            endpoint.bind("/proc/self/fd/%d/socket" % folder)
        manager = self.manager("backup")
        original = d.opened

        def opened(path, flags=0, folder=None):
            if path == "vanishes":
                (logs / "vanishes").unlink()
            return original(path, flags, folder)
        details = tarfile.TarFile.gettarinfo

        def changed(archive, *args, **kwargs):
            info = details(archive, *args, **kwargs)
            if info.name.endswith("grows"):
                (logs / "grows").write_text("12345678")
            if info.name.endswith("shrinks"):
                (logs / "shrinks").write_text("12")
            return info
        with mock.patch.object(d, "opened", opened), mock.patch.object(tarfile.TarFile, "gettarinfo", changed):
            path = manager.execute()["data"]["backup_path"]
        with tarfile.open(path) as archive:
            read = {Path(member.name).name: archive.extractfile(member).read() for member in archive if member.isfile() and "/logs/" in member.name}
        self.assertEqual(read, {"grows": b"1234", "shrinks": b"12", "link": b"", LOG: b"a terminal"})

    def test_a_backup_never_follows_a_link_that_appears_meanwhile(self):
        self.ready(terminals=1)
        outside = self.base / "outside"
        outside.mkdir()
        (outside / "shadow").write_text("secret")
        original = d.opened
        for name, target in (("logs", outside), ("known_hosts", outside / "shadow")):
            def swapped(path, flags=0, folder=None):
                if path == name:
                    place = self.data / name if name == "logs" else self.data / "ssh" / name
                    place.rename(self.base / ("moved-" + name))
                    place.symlink_to(target)
                return original(path, flags, folder)
            with self.subTest(name=name), mock.patch.object(d, "opened", swapped):
                self.assert_error("unsafe_path", lambda: self.run_action("backup"))
            place = self.data / name if name == "logs" else self.data / "ssh" / name
            place.unlink()
            (self.base / ("moved-" + name)).rename(place)
            self.assertFalse(list((self.directory / "backups").glob("*.partial")))
            self.assertEqual(self.run_action("status")["phase"], "ready")

    def test_a_portal_that_is_gone_comes_back_next_to_its_terminals(self):
        self.ready(terminals=1)
        for gone in ("stopped", "removed"):
            with self.subTest(gone=gone):
                if gone == "stopped":
                    self.engine.containers["portal"]["State"]["Running"] = False
                else:
                    del self.engine.containers["portal"]
                self.assertEqual(self.run_action("install")["phase"], "ready")
                self.assert_only_portal_was_replaced(OLD)
                self.assertEqual(len(self.engine.sessions), 1)
        # Without the terminals' container there is nothing to spare.
        self.engine.end("sessions")
        self.assertNotEqual(self.run_action("status")["phase"], "ready")
        self.assertEqual(self.run_action("install")["phase"], "ready")
        self.assertNotEqual(self.ids()["tailscale"], self.before["tailscale"])

    def test_another_address_does_not_end_terminals(self):
        self.install()
        self.before = self.ids()
        self.terminals(1)
        self.engine.state, self.engine.cert_enabled = "Running", True
        self.run_action("configure_https")
        self.assertEqual(self.record()["public_url"], "https://" + FQDN)
        self.passkey_created()
        self.assert_only_portal_was_replaced(OLD)
        self.assertEqual(len(self.engine.sessions), 1)

    def test_a_broken_network_is_repaired_only_with_consent(self):
        self.ready(terminals=1)
        self.engine.namespace_mismatch = True
        self.assertFalse(self.run_action("status")["data"]["network_namespace_consistent"])
        for action in ("install", "backup"):
            self.assert_error("active_sessions", lambda: self.run_action(action))
        self.assert_error("active_sessions", lambda: self.run_action("update", image=NEXT))
        self.assertEqual(self.ids(), self.before)
        self.run_action("install", allow_session_interruptions=True)
        self.assert_everything_was_replaced(OLD)

    def test_a_portal_that_cannot_open_terminals_is_not_ready(self):
        self.ready()
        self.engine.keeper_broken = True
        status = self.run_action("status")
        self.assertNotEqual(status["phase"], "ready")
        self.assertIn("can't open terminals", status["message"])
        with mock.patch.object(d.time, "monotonic", side_effect=range(1000)), mock.patch.object(d.time, "sleep"):
            with self.assertRaises(d.DeployError) as raised:
                self.run_action("install")
        self.assertIn("keeps the terminals", str(raised.exception))

    def test_uninstall_asks_first_and_leaves_no_volume(self):
        self.ready(terminals=1)
        self.assert_error("active_sessions", lambda: self.run_action("uninstall"))
        self.assertEqual(self.ids(), self.before)
        self.run_action("uninstall", allow_session_interruptions=True)
        self.assertEqual(self.engine.containers, {})
        self.assertIsNone(self.engine.volume)
        self.assertTrue((self.data / "portal.db").exists())
        self.assertEqual(self.run_action("install")["phase"], "ready")
        self.assertEqual(set(self.engine.containers), {"tailscale", "sessions", "portal"})

    def test_a_volume_of_somebody_else_is_never_used_or_removed(self):
        name = "portal-" + ID + "_run"
        ours = {"type": "tmpfs", "device": "tmpfs", "o": "size=64m"}
        self.engine.volume = {"Name": name, "Driver": "local", "Options": ours, "Labels": {"theirs": "yes"}}
        self.assert_error("ownership_mismatch", self.install)
        self.assertFalse([argv for argv in self.commands() if "up" in argv or "rm" in argv])
        self.engine.volume = None
        self.run_action("install")
        volume = copy.deepcopy(self.engine.volume)
        for change in ({"Driver": "nfs"}, {"Options": None}, {"Options": {"type": "none", "o": "bind", "device": "/tmp"}}):
            self.engine.volume = {**volume, **change}
            for action in ("status", "uninstall", "backup"):
                self.assert_error("ownership_mismatch", lambda: self.run_action(action))
        self.engine.volume = volume
        self.engine.foreign_volume = True
        self.assert_error("ownership_mismatch", lambda: self.run_action("uninstall", delete_data=True))
        self.assertTrue(self.engine.containers)

    def test_a_record_that_makes_no_sense_is_refused(self):
        self.install()
        good = self.record()
        for change in ({"tailscale_image": "evil/tailscale:v1.104.4@sha256:" + "1" * 64}, {"tailscale_image": "tailscale/tailscale:latest"},
                       {"keeper": {"image_id": "latest", "version": "1.0.0", "protocols": [1]}}, {"keeper": {"image_id": OLD, "version": "1.0.0", "protocols": []}}):
            d.atomic_json(self.directory / "deployment.json", {**good, **change})
            self.assert_error("invalid_record", lambda: self.run_action("status"))
        # Of an older installer.
        d.atomic_json(self.directory / "deployment.json", {**good, "tailscale_image": OLDER_TAILSCALE})
        self.assertEqual(self.run_action("status")["phase"], "awaiting_login")


class ConversationTests(TerminalCase):
    """What a person reads."""
    def setUp(self):
        super().setUp()
        test = self
        patcher = mock.patch.object(d.Manager, "prerequisites", lambda manager: test.manager("inspect").prerequisites())
        patcher.start()
        self.addCleanup(patcher.stop)

    def talk(self, *argv):
        said, options = [], d.parse(list(argv))

        def ask(question):
            raise AssertionError("asked: " + question)
        installer = d.Installer(options, self.root, self.engine, ask, said.append, lambda _seconds: None)
        getattr(installer, options.command)()
        return "\n".join(said)

    def test_an_update_says_that_terminals_stay_and_what_stays_behind(self):
        self.ready(terminals=3)
        said = self.talk("update", "--image", NEXT)
        self.assertIn("Portal is now 0.7.1.\n3 terminals stay open.\nTerminals still use version 0.7.0.", said)
        said = self.talk("status")
        self.assertIn("Version: 0.7.1\nOpen terminals: 3\nTerminals still use version 0.7.0. Run \"update\" again when none is open", said)
        self.assertNotIn("Not OK", said)
        self.assertIn("up to date.\nTerminals still use", self.talk("update", "--image", NEXT))
        self.assertIn("Backup: ", self.talk("backup"))
        self.terminals(0)
        self.assertNotIn("still use", self.talk("update", "--image", NEXT))
        self.assertNotIn("still use", self.talk("status"))

    def test_one_terminal_is_one_terminal(self):
        self.ready(terminals=1)
        self.assertIn("\n1 terminal stays open.\n", self.talk("update", "--image", NEXT))


if __name__ == "__main__":
    import unittest
    unittest.main()
