"""Exercise the backup boundary with synthetic procfs and a stateful service controller."""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
from contextlib import closing
from types import SimpleNamespace
import unittest
from unittest.mock import patch


source_path = Path(os.environ.get("INFINITE_BACKUP_SOURCE", Path(__file__).parents[1] / "deploy/ubuntu/backup.py"))
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("backup", source_path)
backup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backup)


class BackupSafety(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        root = Path(self.temporary.name)
        self.source = root / "data"
        self.output = root / "output"
        self.proc = root / "proc"
        self.brain = root / "brain"
        self.brain_config = root / "brain-service.json"
        self.brain_unit = root / "brain.service"
        self.brain_runtime = root / "runtime"
        for path in (self.source, self.output, self.proc, self.brain):
            path.mkdir()
        self.brain.chmod(0o700)
        for name in ("control", "control-home", "agent-home", "workspaces", "cmux"):
            (self.source / name).mkdir()
            (self.source / name / "fixture").write_text(name + " state")
        for name in ("knowledge.sqlite3", "routing.sqlite3", "queue.sqlite3"):
            with closing(sqlite3.connect(self.brain / name)) as database:
                database.execute("CREATE TABLE records (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
                database.execute("INSERT INTO records VALUES ('snapshot-generation', 'fixture')")
                database.commit()
            (self.brain / name).chmod(0o600)
        self.brain_config.write_text(json.dumps({"directory": str(self.brain)}) + "\n")
        self.brain_config.chmod(0o600)
        self.brain_unit.write_text("[Service]\nExecStart=/usr/bin/python3 brain_service.py\n")
        self.brain_unit.chmod(0o644)
        self.brain_runtime = self.brain_runtime / "scripts"
        self.brain_runtime.mkdir(parents=True)
        for name in ("brain_service.py", "brain.py", "routing.py"):
            path = self.brain_runtime / name
            path.write_text("synthetic runtime: " + name + "\n")
            path.chmod(0o644)
        profiles = self.brain_runtime.parent / "profiles.json"
        profiles.write_text('{"implementers": []}\n')
        profiles.chmod(0o644)
        self.config = {"brainService": "brain.service", "brainDirectory": str(self.brain),
                       "brainConfig": str(self.brain_config), "brainUnitFiles": [str(self.brain_unit)],
                       "brainRuntimeFiles": [str(self.brain_runtime / name) for name in ("brain_service.py", "brain.py", "routing.py")] + [str(profiles)]}
        self.groups = {unit: "/system.slice/" + unit for unit in ("infinite.service", "infinite-cmux.service", "brain.service")}
        self.writer("101", self.groups["infinite.service"])
        self.writer("102", self.groups["infinite-cmux.service"])
        self.writer("104", self.groups["brain.service"])
        (self.proc / "104" / "cmdline").write_bytes(("/usr/bin/python3\0" + str(self.brain_runtime / "brain_service.py") + "\0--config\0" + str(self.brain_config) + "\0").encode())
        (self.output / "previous.tar.gz.age").write_bytes(b"known-good prior archive")
        self.frozen = set()
        self.calls = []
        self.copied = []
        self.copy_error = True
        self.partial_freeze_error = False
        self.thaw_error = False
        self.watchdog_fires = False
        self.exec_config = str(self.brain_config)
        self.exec_extra = ""
        self.addCleanup(patch.stopall)
        patch.object(backup, "Path", side_effect=lambda path: self.proc if str(path) == "/proc" else Path(path)).start()
        real_stat = Path.stat
        def stat_with_system_owner(path, *args, **kwargs):
            result = real_stat(path, *args, **kwargs)
            if path in (self.brain_config, self.brain_unit, *map(Path, self.config["brainRuntimeFiles"])):
                values = tuple(result)
                return os.stat_result(values[:4] + (0,) + values[5:])
            return result
        patch.object(Path, "stat", new=stat_with_system_owner).start()
        patch.object(backup.pwd, "getpwnam", return_value=SimpleNamespace(pw_uid=os.getuid())).start()
        patch.object(backup.shutil, "disk_usage", return_value=SimpleNamespace(free=10 * 1024 ** 3)).start()
        patch.object(backup, "run", side_effect=self.run_command).start()
        self.emergency = patch.object(backup.subprocess, "run", return_value=SimpleNamespace(returncode=0)).start()

    def writer(self, pid, group):
        directory = self.proc / pid
        directory.mkdir(exist_ok=True)
        (directory / "cgroup").write_text("0::" + group + "\n")
        (directory / "stat").write_text(pid + " (synthetic worker) " + " ".join(["S"] + ["0"] * 18 + ["12345"]))

    def run_command(self, *args, **kwargs):
        self.calls.append(args)
        if args[0] == "du":
            return "100 " + args[-1]
        if args[0] == "systemd-run":
            return ""
        if args[0] == "systemctl":
            action = args[1]
            if action == "is-active":
                return "active"
            if action == "show":
                unit = args[2]
                if "LoadState" in args:
                    return "loaded" if unit in self.groups else "not-found"
                if "--property=ControlGroup" in args:
                    return self.groups[unit]
                if "User" in args:
                    return "brain-user"
                if "FragmentPath" in args:
                    return str(self.brain_unit)
                if "DropInPaths" in args:
                    return ""
                if "ExecStart" in args:
                    return "{ path=/usr/bin/python3 ; argv[]=/usr/bin/python3 " + str(self.brain_runtime / "brain_service.py") + " --config " + self.exec_config + self.exec_extra + " ; ignore_errors=no ; }"
                if "MainPID" in args:
                    return "104"
                if "FreezerState" in args:
                    return "frozen" if unit in self.frozen else "running"
            if action == "freeze":
                self.frozen.add(args[2])
                if self.partial_freeze_error:
                    raise subprocess.CalledProcessError(1, args)
                self.frozen.update(args[2:])
                return ""
            if action == "thaw":
                if self.thaw_error and args[2] == "infinite.service":
                    raise subprocess.CalledProcessError(1, args)
                self.frozen.discard(args[2])
                return ""
            if action == "stop":
                return ""
        if args[0] == "sync":
            return ""
        if args[0] == "cp":
            self.assertEqual(self.frozen, set(self.groups), "Copy started without freezing every supported writer")
            original, destination = Path(args[-2]), Path(args[-1])
            shutil.copytree(original, destination)
            if original.name == "brain":
                databases = sorted(path.name for path in destination.glob("*.sqlite3"))
                for name in databases:
                    with closing(sqlite3.connect(destination / name)) as database:
                        self.assertEqual(database.execute("SELECT value FROM records WHERE key='snapshot-generation'").fetchone(), ("fixture",))
                self.copied.append((original.name, databases))
            else:
                self.copied.append((original.name, (destination / "fixture").read_text()))
            if original.name == "brain":
                if self.watchdog_fires:
                    self.frozen.discard("brain.service")
                if self.copy_error:
                    raise subprocess.TimeoutExpired(args, 30)
            return ""
        raise AssertionError("Unexpected external command: " + repr(args))

    def assert_no_snapshot_published(self):
        self.assertEqual(sorted(path.name for path in self.output.iterdir()), ["previous.tar.gz.age"])
        self.assertEqual((self.output / "previous.tar.gz.age").read_bytes(), b"known-good prior archive")
        self.assertEqual(list(self.source.glob(".backup-*")), [])

    def test_snapshot_copies_all_brain_databases_together_and_thaws_every_writer_after_timeout(self):
        with self.assertRaises(subprocess.TimeoutExpired):
            backup.create_backup(self.source, self.output, "age1synthetic", self.config)
        self.assertIn(("cmux", "cmux state"), self.copied)
        self.assertIn(("brain", ["knowledge.sqlite3", "queue.sqlite3", "routing.sqlite3"]), self.copied)
        self.assertEqual(self.frozen, set())
        watchdog = next(call for call in self.calls if call[0] == "systemd-run")
        self.assertEqual(watchdog[-3:], ("infinite.service", "infinite-cmux.service", "brain.service"))
        self.assert_no_snapshot_published()

    def test_partial_freeze_and_thaw_failure_still_attempts_both_and_keeps_watchdog(self):
        self.partial_freeze_error = True
        self.thaw_error = True
        with self.assertRaisesRegex(RuntimeError, "watchdog remains armed"):
            backup.create_backup(self.source, self.output, "age1synthetic", self.config)
        thaws = [call[2] for call in self.calls if call[:2] == ("systemctl", "thaw")]
        self.assertEqual(thaws, ["infinite.service", "infinite-cmux.service", "brain.service"])
        self.assertFalse(any(call[:2] == ("systemctl", "stop") for call in self.calls))
        self.assertEqual([call.args[0][2] for call in self.emergency.call_args_list], ["infinite.service", "infinite-cmux.service", "brain.service"])
        self.assertEqual(self.copied, [])
        self.assert_no_snapshot_published()

    def test_untracked_writer_is_rejected_before_any_freeze(self):
        self.writer("103", "/system.slice/untracked.service")
        with self.assertRaisesRegex(RuntimeError, "outside"):
            backup.create_backup(self.source, self.output, "age1synthetic", self.config)
        self.assertFalse(any(call[0] == "systemd-run" or call[:2] == ("systemctl", "freeze") for call in self.calls))

    def test_broad_service_cgroup_is_rejected(self):
        self.groups["infinite.service"] = "/system.slice"
        self.writer("101", "/system.slice")
        with self.assertRaisesRegex(RuntimeError, "unexpected cgroup"):
            backup.create_backup(self.source, self.output, "age1synthetic", self.config)
        self.assertEqual(self.copied, [])

    def test_host_without_cmux_retains_original_directory_coverage(self):
        del self.groups["infinite-cmux.service"]
        shutil.rmtree(self.proc / "102")
        shutil.rmtree(self.source / "cmux")
        services, _, names, writers, _ = backup.backup_plan(self.source, self.config)
        self.assertEqual(services, ["infinite.service", "brain.service"])
        self.assertEqual(set(names), {"control", "control-home", "agent-home", "workspaces", "brain"})
        self.assertEqual(set(writers), {"101", "104"})

    def test_legacy_backup_plan_is_supported_when_no_brain_is_installed(self):
        del self.groups["brain.service"]
        shutil.rmtree(self.proc / "104")
        services, _, names, _, brain = backup.backup_plan(self.source, {})
        self.assertEqual(services, ["infinite.service", "infinite-cmux.service"])
        self.assertEqual(set(names), {"control", "control-home", "agent-home", "workspaces", "cmux"})
        self.assertIsNone(brain)

    def test_partial_brain_configuration_fails_closed(self):
        with self.assertRaisesRegex(RuntimeError, "complete service, store"):
            backup.backup_plan(self.source, {"brainService": "brain.service"})

    def test_brain_main_process_must_use_exact_config_argv(self):
        cmdline = self.proc / "104" / "cmdline"
        writer = str(self.brain_runtime / "brain_service.py")
        for decoy in (str(self.brain_config) + ".other", "prefix-" + str(self.brain_config)):
            with self.subTest(decoy=decoy):
                cmdline.write_bytes(("/usr/bin/python3\0" + writer + "\0--config\0" + decoy + "\0").encode())
                with self.assertRaisesRegex(RuntimeError, "exactly match"):
                    backup.backup_plan(self.source, self.config)

    def test_effective_unit_rejects_config_prefix_suffix_and_extra_argv(self):
        for decoy, extra in ((str(self.brain_config) + ".other", ""),
                             ("prefix-" + str(self.brain_config), ""),
                             (str(self.brain_config), " --config " + str(self.brain_config))):
            with self.subTest(decoy=decoy, extra=extra):
                self.exec_config = decoy
                self.exec_extra = extra
                with self.assertRaisesRegex(RuntimeError, "exactly match"):
                    backup.backup_plan(self.source, self.config)

    def test_brain_main_process_rejects_extra_decoy_argv(self):
        cmdline = self.proc / "104" / "cmdline"
        cmdline.write_bytes(("/usr/bin/python3\0" + str(self.brain_runtime / "brain_service.py") + "\0--config\0" + str(self.brain_config) + "\0--config\0" + str(self.brain_config) + "\0").encode())
        with self.assertRaisesRegex(RuntimeError, "exactly match"):
            backup.backup_plan(self.source, self.config)

    def test_active_unconfigured_brain_writer_fails_closed(self):
        process = self.proc / "105"
        process.mkdir()
        (process / "cmdline").write_bytes(b"/usr/bin/python3\0brain_service.py\0--config\0private.json\0")
        with self.assertRaisesRegex(RuntimeError, "brain writer is running"):
            backup.assert_no_unconfigured_brain_writer()

    def test_cmux_directory_symlink_is_rejected(self):
        shutil.rmtree(self.source / "cmux")
        (self.source / "cmux").symlink_to(self.source / "workspaces", target_is_directory=True)
        with self.assertRaisesRegex(RuntimeError, "real directories"):
            backup.backup_plan(self.source, self.config)

    def test_watchdog_thaw_during_copy_rejects_snapshot_and_thaws_other_service(self):
        self.copy_error = False
        self.watchdog_fires = True
        with self.assertRaisesRegex(RuntimeError, "Watchdog thawed"):
            backup.create_backup(self.source, self.output, "age1synthetic", self.config)
        self.assertEqual(self.frozen, set())
        self.assert_no_snapshot_published()

    def test_configured_audit_checkpoint_fails_closed_on_missing_or_http_error_and_succeeds_with_metadata(self):
        root = Path(self.temporary.name)
        staging = root / "staging"
        staging.mkdir()
        missing_cfg = dict(self.config, auditClientConfig=str(root / "missing-client.json"))
        with self.assertRaisesRegex(RuntimeError, "missing"):
            backup.capture_audit_checkpoint(staging, missing_cfg)

        client_file = root / "backup-client.json"
        client_file.write_text(json.dumps({"origin": "http://127.0.0.1:41999", "token": "tok"}) + "\n")
        client_file.chmod(0o600)
        real_stat = Path.stat
        def stat_with_client_owner(path, *args, **kwargs):
            result = real_stat(path, *args, **kwargs)
            if path == client_file:
                values = tuple(result)
                return os.stat_result(values[:4] + (0,) + values[5:])
            return result

        cfg = dict(self.config, auditClientConfig=str(client_file))
        with patch.object(Path, "stat", new=stat_with_client_owner):
            with patch.object(backup.urllib.request, "urlopen", side_effect=OSError("connection refused")):
                with self.assertRaisesRegex(RuntimeError, "Could not fetch audit checkpoint"):
                    backup.capture_audit_checkpoint(staging, cfg)

            class FakeResponse:
                def __init__(self, status, body):
                    self.status = status
                    self._body = body
                def read(self):
                    return self._body
                def __enter__(self):
                    return self
                def __exit__(self, *args):
                    return False

            with patch.object(backup.urllib.request, "urlopen", return_value=FakeResponse(503, b"{}")):
                with self.assertRaisesRegex(RuntimeError, "HTTP 503"):
                    backup.capture_audit_checkpoint(staging, cfg)

            with patch.object(backup.urllib.request, "urlopen", return_value=FakeResponse(200, b'{"bad":true}')):
                with self.assertRaisesRegex(RuntimeError, "malformed"):
                    backup.capture_audit_checkpoint(staging, cfg)

            incomplete = {
                "checkpoint": {
                    "version": 1,
                    "instanceId": "00000000-0000-4000-8000-000000000001",
                    "restoreEpoch": 2,
                    "seq": 42,
                },
                "signature": "sig",
                "publicKey": "pub",
            }
            with patch.object(backup.urllib.request, "urlopen", return_value=FakeResponse(200, json.dumps(incomplete).encode("utf-8"))):
                with self.assertRaisesRegex(RuntimeError, "missing required fields"):
                    backup.capture_audit_checkpoint(staging, cfg)

            valid = {
                "checkpoint": {
                    "version": 1,
                    "instanceId": "00000000-0000-4000-8000-000000000001",
                    "restoreEpoch": 2,
                    "seq": 42,
                    "headHash": "a" * 64,
                    "haltRevision": 3,
                    "haltDigest": "b" * 64,
                    "haltEpochRevision": 4,
                    "haltEpochDigest": "c" * 64,
                    "state": "consistent",
                    "recordedAt": "2026-12-30T00:00:00.000000Z",
                },
                "signature": "A" * 86,
                "publicKey": "B" * 43,
            }
            missing_pub = {"checkpoint": valid["checkpoint"], "signature": valid["signature"]}
            with patch.object(backup.urllib.request, "urlopen", return_value=FakeResponse(200, json.dumps(missing_pub).encode("utf-8"))):
                with self.assertRaisesRegex(RuntimeError, "malformed"):
                    backup.capture_audit_checkpoint(staging, cfg)

            bool_seq = {
                **valid,
                "checkpoint": {**valid["checkpoint"], "seq": True},
            }
            with patch.object(backup.urllib.request, "urlopen", return_value=FakeResponse(200, json.dumps(bool_seq).encode("utf-8"))):
                with self.assertRaisesRegex(RuntimeError, "invalid field values"):
                    backup.capture_audit_checkpoint(staging, cfg)

            with patch.object(backup.urllib.request, "urlopen", return_value=FakeResponse(200, json.dumps(valid).encode("utf-8"))):
                meta = backup.capture_audit_checkpoint(staging, cfg)
            self.assertEqual(meta, {
                "present": True,
                "file": "audit-checkpoint.json",
                "instanceId": "00000000-0000-4000-8000-000000000001",
                "restoreEpoch": 2,
                "seq": 42,
            })
            self.assertTrue((staging / "audit-checkpoint.json").is_file())


@unittest.skipUnless(sys.platform == "linux" and shutil.which("getfacl") and shutil.which("setfacl"), "Linux ACL utilities are required")
class BackupACLs(unittest.TestCase):
    def test_archive_restores_named_and_default_acls_with_modes_and_owners(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            original = root / "original"
            restored = root / "restored"
            original.mkdir(mode=0o700)
            restored.mkdir(mode=0o700)
            workspace = original / "workspace"
            workspace.mkdir(mode=0o750)
            content = workspace / "fixture"
            content.write_text("synthetic ACL recovery fixture\n")
            content.chmod(0o640)
            subprocess.run(["setfacl", "-m", "u:60001:r-x,d:u::rwx,d:u:60001:r-x,d:g::r-x,d:m::r-x,d:o::---", str(workspace)], check=True)
            subprocess.run(["setfacl", "-m", "u:60001:r--", str(content)], check=True)
            archive = root / "snapshot.tar.gz"
            with archive.open("wb") as target:
                subprocess.run(backup.archive_command(original), stdout=target, check=True)
            subprocess.run(["tar", "--extract", "--gzip", "--acls", "--numeric-owner", "--same-owner", "--same-permissions", "--keep-old-files", "--file=" + str(archive), "--directory=" + str(restored)], check=True)
            for relative in ("workspace", "workspace/fixture"):
                left, right = original / relative, restored / relative
                acl = lambda path: subprocess.check_output(["getfacl", "--numeric", "--omit-header", str(path)], text=True, stderr=subprocess.DEVNULL)
                self.assertEqual(acl(left), acl(right), "Recovery lost an access or default ACL")
                self.assertEqual((stat.S_IMODE(left.stat().st_mode), left.stat().st_uid, left.stat().st_gid), (stat.S_IMODE(right.stat().st_mode), right.stat().st_uid, right.stat().st_gid))
            self.assertEqual(content.read_bytes(), (restored / "workspace/fixture").read_bytes())


if __name__ == "__main__":
    unittest.main()
