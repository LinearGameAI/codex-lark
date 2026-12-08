import importlib.util
import json
from pathlib import Path
import tarfile
import tempfile
import unittest


def load_module(filename, name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).resolve().parents[1] / 'deploy' / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


pack = load_module('package-docs-release.py', 'docs_package')
SHA = 'a' * 40
RUNTIME = {'platform': 'linux', 'arch': 'arm64', 'nodeMajor': 22}


class PackageTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name) / 'workspace'
        self.root.mkdir()
        for name in (*pack.FILES, 'dist/docs-mcp/auth.js', 'node_modules/example/bin.js'):
            file = self.root / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text('release fixture\n')
        self.output = Path(self.temporary.name) / 'release.tar.gz'

    def test_explicit_files_only_and_safe_npm_bin_link_materialized(self):
        (self.root / '.env.prod').write_text('never-package-user-credentials')
        (self.root / '.data').mkdir()
        (self.root / '.data' / 'auth.sqlite').write_text('never-package-user-grants')
        directory = self.root / 'node_modules' / '.bin'
        directory.mkdir()
        (directory / 'example').symlink_to('../example/bin.js')
        result = pack.package_release(self.root, self.output, SHA, RUNTIME)
        self.assertEqual(result['arch'], 'arm64')
        with tarfile.open(self.output) as archive:
            members = archive.getmembers()
            self.assertTrue(all(item.isfile() or item.isdir() for item in members))
            self.assertFalse(any(item.name.startswith(('.env', '.data')) for item in members))
            self.assertEqual(archive.extractfile('node_modules/.bin/example').read(), b'release fixture\n')
            manifest = json.load(archive.extractfile('deploy/release-manifest.json'))
            self.assertEqual(manifest, {**RUNTIME, 'commit': SHA, 'accessTokenTtlSeconds': 86400})

    def test_external_or_directory_symlinks_rejected_without_creating_archive(self):
        outside = Path(self.temporary.name) / 'outside'
        outside.write_text('do-not-export')
        link = self.root / 'node_modules' / 'unsafe'
        link.symlink_to(outside)
        with self.assertRaises(ValueError):
            pack.package_release(self.root, self.output, SHA, RUNTIME)
        self.assertFalse(self.output.exists())
        link.unlink()
        link.symlink_to(self.root / 'node_modules', target_is_directory=True)
        with self.assertRaises(ValueError):
            pack.package_release(self.root, self.output, SHA, RUNTIME)
        self.assertFalse(self.output.exists())

    def test_wrong_arch_commit_and_overwrite_rejected(self):
        with self.assertRaises(ValueError):
            pack.package_release(self.root, self.output, SHA, {**RUNTIME, 'arch': 'x64'})
        with self.assertRaises(ValueError):
            pack.package_release(self.root, self.output, '../unsafe', RUNTIME)
        self.output.write_text('preserve existing file')
        with self.assertRaises(FileExistsError):
            pack.package_release(self.root, self.output, SHA, RUNTIME)
        self.assertEqual(self.output.read_text(), 'preserve existing file')

    def test_deploy_ancestor_link_cannot_export_external_files(self):
        outside = Path(self.temporary.name) / 'outside-deploy'
        (self.root / 'deploy').rename(outside)
        (self.root / 'deploy').symlink_to(outside, target_is_directory=True)
        with self.assertRaises(ValueError):
            pack.package_release(self.root, self.output, SHA, RUNTIME)
        self.assertFalse(self.output.exists())


if __name__ == '__main__':
    unittest.main()
