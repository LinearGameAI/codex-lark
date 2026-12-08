"""Exercise a temporary copy of the fixed-path deployer, never /etc or systemd."""
import hashlib
import io
import json
import os
from pathlib import Path
import shlex
import subprocess
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "deploy/docs-mcp-remote-deploy.sh"

DISPATCH = r'''#!/usr/bin/env python3
import fcntl,json,os,pathlib,signal,subprocess,sys
root=pathlib.Path(os.environ['DEPLOY_TEST_ROOT']);state_path=root/'state.json'
state=json.loads(state_path.read_text());name=pathlib.Path(sys.argv[0]).name;args=sys.argv[1:]
def save():state_path.write_text(json.dumps(state))
def new_release():return (root/'app/current').resolve()!=root/'app/releases/old'
state['calls'].append([name,*args]);save()
if name=='flock':
    if os.environ.get('FAIL_LOCK')=='1':sys.exit(1)
    fcntl.flock(9,fcntl.LOCK_EX|fcntl.LOCK_NB)
elif name=='id':print(os.getuid())
elif name=='node':
    if args[-1:]==['deploy/docs-mcp-smoke.mjs'] and os.environ.get('FAIL_SMOKE')=='1':sys.exit(1)
elif name=='runuser':sys.exit(subprocess.call(args[args.index('--')+1:]))
elif name=='mv':
    files=[arg for arg in args if not arg.startswith('-')]
    os.replace(files[0],files[1])
    if '.current-next-' in files[0] and os.environ.get('INTERRUPT_SWITCH')=='1':os.kill(os.getppid(),signal.SIGTERM)
elif name=='sleep':pass
elif name=='curl':
    if '--write-out' in args:print(os.environ.get('ANON_STATUS','401'),end='')
    elif new_release() and os.environ.get('FAIL_HEALTH')=='1':sys.exit(22)
    else:print(json.dumps({'status':'ok','service':'wrong-service' if new_release() and os.environ.get('BAD_HEALTH_ID')=='1' else 'codex-lark-docs'}))
elif name=='systemctl':
    unit=next((arg for arg in args if arg.endswith('.service')),'')
    if args[0]=='show':
        prop=args[args.index('-p')+1]
        if prop=='MainPID':print(state['docsPid'] if unit=='codex-lark-docs.service' else state['adminPid'] if unit=='yoroll-admin-mcp.service' else state['caddyPid'])
        elif prop=='LoadState':print('loaded')
        elif prop=='User':print('codex-lark-docs')
        elif prop=='WorkingDirectory':print(root/'app/current')
        else:sys.exit(1)
    elif args[0]=='restart':
        if unit!='codex-lark-docs.service':raise SystemExit('Unexpected legacy restart')
        target=(root/'app/current').resolve();state['restarts'].append(str(target));save()
        if new_release() and os.environ.get('FAIL_RESTART')=='1':sys.exit(1)
        state['docsPid']+=1;pid=root/'proc'/str(state['docsPid']);pid.mkdir(exist_ok=True)
        cwd=root/'app/releases/old' if new_release() and os.environ.get('BAD_CWD')=='1' else target
        (pid/'cwd').symlink_to(cwd)
        if new_release() and os.environ.get('CHANGE_LEGACY')=='1':state['caddyPid']+=1
        save()
    elif args[0]=='is-active':sys.exit(0)
    else:sys.exit(1)
else:sys.exit(1)
'''


class Harness:
    def __init__(self, *, reserve=None, inode_reserve=None):
        self.temporary = tempfile.TemporaryDirectory(prefix="docs-deploy-test-")
        self.root = Path(self.temporary.name).resolve()
        self.base = self.root / "app"
        self.previous = self.base / "releases/old"
        self.previous.mkdir(parents=True)
        (self.base / "current").symlink_to(self.previous)
        self.config = self.root / "config"
        self.config.mkdir(mode=0o750)
        self.state_dir = self.root / "private-state"
        self.state_dir.mkdir(mode=0o700)
        self.key = self.config / "storage.key"
        self.environment = self.config / "service.env"
        self.key.write_text("test-only-key-sentinel")
        self.environment.write_text("test-only-env-sentinel")
        self.key.chmod(0o640)
        self.environment.chmod(0o600)
        self.database = self.state_dir / "auth.sqlite"
        self.database.write_text("test-only-state-sentinel")
        (self.root / "lock-parent").mkdir()
        (self.root / "proc/100").mkdir(parents=True)
        (self.root / "proc/100/cwd").symlink_to(self.previous)
        self.state_path = self.root / "state.json"
        self.state_path.write_text(json.dumps({"docsPid": 100, "adminPid": 200, "caddyPid": 300, "calls": [], "restarts": []}))
        self.bin = self.root / "bin"
        self.bin.mkdir()
        dispatch = self.bin / "dispatch"
        dispatch.write_text(DISPATCH)
        dispatch.chmod(0o755)
        for command in ("flock", "id", "node", "runuser", "mv", "sleep", "curl", "systemctl"):
            (self.bin / command).symlink_to(dispatch)
        source = SOURCE.read_text()
        replacements = {
            "for attempt in $(seq 1 20); do": "for attempt in $(seq 1 2); do",
            "readonly ROOT_UID=0": f"readonly ROOT_UID={os.getuid()}",
            "readonly BASE=/opt/codex-lark-docs": "readonly BASE=" + shlex.quote(str(self.base)),
            "readonly CONFIG_DIR=/etc/codex-lark-docs": "readonly CONFIG_DIR=" + shlex.quote(str(self.config)),
            "readonly STATE_DIR=/var/lib/codex-lark-docs": "readonly STATE_DIR=" + shlex.quote(str(self.state_dir)),
            "readonly LOCK_DIR=/run/lock/codex-lark-docs": "readonly LOCK_DIR=" + shlex.quote(str(self.root / "lock-parent/deployer")),
            "readonly PROC_ROOT=/proc": "readonly PROC_ROOT=" + shlex.quote(str(self.root / "proc")),
            "export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin": "export PATH=" + shlex.quote(str(self.bin) + os.pathsep + os.environ["PATH"]),
        }
        if reserve is not None:
            replacements["readonly MIN_FREE_BYTES=268435456"] = f"readonly MIN_FREE_BYTES={reserve}"
        if inode_reserve is not None:
            replacements["readonly MIN_FREE_INODES=2048"] = f"readonly MIN_FREE_INODES={inode_reserve}"
        for original, replacement in replacements.items():
            if source.count(original) != 1:
                raise AssertionError("Fixed-path test wrapper drifted")
            source = source.replace(original, replacement)
        self.script = self.root / "deployer.sh"
        self.script.write_text(source)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.temporary.cleanup()

    def archive(self, extras=(), manifest=None, overrides=None):
        manifest = manifest or {"commit": "a" * 40, "platform": "linux", "arch": "arm64", "nodeMajor": 22, "accessTokenTtlSeconds": 86400}
        files = {
            "package.json": json.dumps({"name": "codex-lark", "type": "module"}),
            "package-lock.json": "{}",
            "dist/docs-mcp/index.js": "// compiled fixture",
            "dist/docs-mcp/auth.js": "// compiled fixture",
            "node_modules/example/index.js": "// architecture-independent fixture",
            "deploy/docs-mcp-remote-deploy.sh": self.script.read_text(),
            "deploy/docs-mcp-smoke.mjs": "// fake node handles only this test fixture",
            "deploy/release-manifest.json": json.dumps(manifest),
        }
        files.update(overrides or {})
        archive = self.root / "release.tgz"
        with tarfile.open(archive, "w:gz") as destination:
            for name, text in files.items():
                payload = text.encode()
                entry = tarfile.TarInfo(name)
                entry.size = len(payload)
                entry.mode = 0o644
                destination.addfile(entry, io.BytesIO(payload))
            for entry, payload in extras:
                destination.addfile(entry, io.BytesIO(payload) if payload is not None else None)
        return archive, hashlib.sha256(archive.read_bytes()).hexdigest()

    def run(self, archive=None, digest=None, **options):
        if archive is None:
            archive, digest = self.archive()
        env = os.environ.copy()
        env["DEPLOY_TEST_ROOT"] = str(self.root)
        env.update({name: str(value) for name, value in options.items()})
        return subprocess.run(["bash", str(self.script), str(archive), digest, "new-release"], text=True, capture_output=True, env=env, timeout=20)

    def state(self):
        return json.loads(self.state_path.read_text())

    def assert_private_unchanged(self, case):
        case.assertEqual(self.key.read_text(), "test-only-key-sentinel")
        case.assertEqual(self.environment.read_text(), "test-only-env-sentinel")
        case.assertEqual(self.database.read_text(), "test-only-state-sentinel")
        case.assertTrue(self.previous.is_dir())


class RemoteDeploymentTests(unittest.TestCase):
    def test_success_switches_only_docs_and_keeps_private_state(self):
        with Harness() as h:
            result = h.run()
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertEqual((h.base / "current").resolve(), h.base / "releases/new-release")
            self.assertEqual(h.state()["restarts"], [str(h.base / "releases/new-release")])
            self.assertIn("healthy_legacy_unchanged", result.stdout)
            self.assertEqual(h.state()["adminPid"], 200)
            self.assertEqual(h.state()["caddyPid"], 300)
            h.assert_private_unchanged(self)

    def test_archive_traversal_links_duplicates_and_unexpected_paths_are_rejected(self):
        names = ["../outside", "/tmp/outside", "dist/../outside", "dist//ambiguous", ".env.prod", "deploy/other-script.sh", "package.json"]
        for name in names:
            with self.subTest(name=name), Harness() as h:
                entry = tarfile.TarInfo(name)
                entry.size = 1
                archive, digest = h.archive([(entry, b"x")])
                result = h.run(archive, digest)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual((h.base / "current").resolve(), h.previous)
                self.assertEqual(h.state()["restarts"], [])
                self.assertFalse((h.base / "releases/new-release").exists())
                h.assert_private_unchanged(self)
        for kind in (tarfile.SYMTYPE, tarfile.LNKTYPE):
            with self.subTest(kind=kind), Harness() as h:
                entry = tarfile.TarInfo("node_modules/unsafe-link")
                entry.type = kind
                entry.linkname = "../../outside"
                archive, digest = h.archive([(entry, None)])
                self.assertNotEqual(h.run(archive, digest).returncode, 0)
                self.assertEqual(h.state()["restarts"], [])

    def test_private_state_group_access_and_oversized_package_are_rejected(self):
        with Harness() as h:
            h.state_dir.chmod(0o750)
            self.assertNotEqual(h.run().returncode, 0)
            self.assertEqual(h.state()["restarts"], [])
            h.assert_private_unchanged(self)
        with Harness() as h:
            archive, digest = h.archive(overrides={"package.json": json.dumps({"name": "codex-lark", "type": "module", "padding": "x" * (1024 * 1024)})})
            self.assertNotEqual(h.run(archive, digest).returncode, 0)
            self.assertFalse((h.base / "releases/new-release").exists())
            self.assertEqual(h.state()["restarts"], [])

    def test_signal_immediately_after_atomic_switch_still_rolls_back(self):
        with Harness() as h:
            result = h.run(INTERRUPT_SWITCH=1)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual((h.base / "current").resolve(), h.previous)
            self.assertEqual(h.state()["restarts"], [str(h.previous)])
            self.assertIn("rolled_back", result.stdout)
            h.assert_private_unchanged(self)

    def test_wrong_manifest_or_digest_never_switches_release(self):
        for field, value in (("arch", "x64"), ("platform", "darwin"), ("nodeMajor", 24), ("accessTokenTtlSeconds", 3600), ("commit", "invalid")):
            with self.subTest(field=field), Harness() as h:
                manifest = {"commit": "a" * 40, "platform": "linux", "arch": "arm64", "nodeMajor": 22, "accessTokenTtlSeconds": 86400, field: value}
                archive, digest = h.archive(manifest=manifest)
                self.assertNotEqual(h.run(archive, digest).returncode, 0)
                self.assertEqual(h.state()["restarts"], [])
        with Harness() as h:
            archive, _ = h.archive()
            self.assertNotEqual(h.run(archive, "0" * 64).returncode, 0)
            self.assertEqual(h.state()["restarts"], [])

    def test_capacity_checks_preserve_old_release(self):
        for arguments in ({"reserve": 2**63}, {"inode_reserve": 2**63}):
            with self.subTest(arguments=arguments), Harness(**arguments) as h:
                self.assertNotEqual(h.run().returncode, 0)
                self.assertFalse((h.base / "releases/new-release").exists())
                self.assertEqual(h.state()["restarts"], [])

    def test_existing_release_and_lock_failure_are_fail_closed(self):
        with Harness() as h:
            existing = h.base / "releases/new-release"
            existing.mkdir()
            (existing / "preserve.txt").write_text("do not overwrite")
            self.assertNotEqual(h.run().returncode, 0)
            self.assertEqual((existing / "preserve.txt").read_text(), "do not overwrite")
            self.assertEqual(h.state()["restarts"], [])
        with Harness() as h:
            self.assertNotEqual(h.run(FAIL_LOCK=1).returncode, 0)
            self.assertFalse((h.base / "releases/new-release").exists())

    def test_smoke_failure_does_not_switch_or_restart(self):
        with Harness() as h:
            self.assertNotEqual(h.run(FAIL_SMOKE=1).returncode, 0)
            self.assertEqual((h.base / "current").resolve(), h.previous)
            self.assertEqual(h.state()["restarts"], [])
            self.assertTrue((h.base / "releases/new-release").is_dir())
            h.assert_private_unchanged(self)

    def test_restart_health_cwd_and_anonymous_failures_roll_back(self):
        for option in ("FAIL_RESTART", "FAIL_HEALTH", "BAD_CWD", "BAD_HEALTH_ID", "ANON_STATUS"):
            with self.subTest(option=option), Harness() as h:
                result = h.run(**{option: "200" if option == "ANON_STATUS" else "1"})
                self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertEqual((h.base / "current").resolve(), h.previous)
                self.assertEqual(h.state()["restarts"], [str(h.base / "releases/new-release"), str(h.previous)])
                self.assertIn("rolled_back", result.stdout)
                self.assertEqual(h.state()["adminPid"], 200)
                self.assertEqual(h.state()["caddyPid"], 300)
                h.assert_private_unchanged(self)

    def test_legacy_pid_change_fails_without_restarting_legacy_service(self):
        with Harness() as h:
            result = h.run(CHANGE_LEGACY=1)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual((h.base / "current").resolve(), h.previous)
            self.assertTrue(all(call[1] != "restart" or call[2] == "codex-lark-docs.service" for call in h.state()["calls"] if call[0] == "systemctl"))
            h.assert_private_unchanged(self)


if __name__ == "__main__":
    unittest.main()
