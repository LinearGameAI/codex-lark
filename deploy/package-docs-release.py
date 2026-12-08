#!/usr/bin/env python3
"""Package a Linux ARM docs release without credentials or mutable service state."""
import argparse
import hashlib
import io
import json
from pathlib import Path
import stat
import subprocess
import tarfile


FILES = ('package.json', 'package-lock.json', 'deploy/docs-mcp-remote-deploy.sh', 'deploy/docs-mcp-smoke.mjs')
TREES = ('dist', 'node_modules')


def package_release(root, output, commit, runtime):
    import re
    root = Path(root).resolve()
    output = Path(output).resolve()
    if not re.fullmatch(r'[0-9a-f]{40}', commit):
        raise ValueError('A full commit hash is required')
    if runtime != {'platform': 'linux', 'arch': 'arm64', 'nodeMajor': 22}:
        raise ValueError('Build production dependencies on Linux ARM64 with Node 22')
    sources = []
    for name in TREES:
        directory = root / name
        if directory.is_symlink() or not directory.is_dir() or output.is_relative_to(directory):
            raise ValueError('Missing release tree or unsafe output location')
        sources.append(directory)
        sources.extend(directory.rglob('*'))
    for name in FILES:
        source = root / name
        # A regular leaf is not sufficient: deploy/ itself might be a link to
        # private files outside the explicitly selected source trees.
        for parent in source.parents:
            if parent == root:
                break
            if parent.is_symlink():
                raise ValueError('Release file has a symlink ancestor')
        sources.append(source)
    for source in sources:
        if not source.resolve(strict=True).is_relative_to(root):
            raise ValueError('Release source escapes the workspace')
        mode = source.lstat().st_mode
        if stat.S_ISLNK(mode):
            target = source.resolve(strict=True)
            # npm .bin links may be materialized, but never follow links outside
            # production dependencies or traverse directory links/loops.
            if not source.is_relative_to(root / 'node_modules') or not target.is_relative_to(root / 'node_modules') or not target.is_file():
                raise ValueError('Unsafe release symlink')
        elif not (stat.S_ISREG(mode) or stat.S_ISDIR(mode)):
            raise ValueError('Release contains a special file')
    manifest = {**runtime, 'commit': commit, 'accessTokenTtlSeconds': 86400}
    encoded = (json.dumps(manifest, sort_keys=True) + '\n').encode()
    output.parent.mkdir(parents=True, exist_ok=True)
    with tarfile.open(output, 'x:gz', dereference=True) as archive:
        for name in (*TREES, *FILES):
            archive.add(root / name, arcname=name)
        entry = tarfile.TarInfo('deploy/release-manifest.json')
        entry.size = len(encoded)
        entry.mode = 0o644
        archive.addfile(entry, io.BytesIO(encoded))
    with output.open('rb') as source:
        digest = hashlib.file_digest(source, 'sha256').hexdigest()
    return {'sha256': digest, 'archiveBytes': output.stat().st_size, **manifest}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--commit', required=True)
    args = parser.parse_args()
    result = subprocess.run(['node', '-p', 'JSON.stringify({platform:process.platform,arch:process.arch,nodeMajor:Number(process.versions.node.split(".")[0])})'], capture_output=True, text=True, check=True)
    print(json.dumps(package_release(Path.cwd(), args.output, args.commit, json.loads(result.stdout))))


if __name__ == '__main__':
    main()
