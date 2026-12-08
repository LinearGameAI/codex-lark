#!/usr/bin/env python3
"""Upload a docs release and submit one SSM deployment from the main-branch Action."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import tarfile
import time

REGION = 'us-east-1'
INSTANCE = 'i-024fa6ac639682ce6'
ACCOUNT = '875891936489'
REPOSITORY = 'LinearGameAI/codex-lark'


class DeploymentError(Exception):
    pass


def aws(*arguments, single_attempt=False):
    environment = os.environ.copy()
    if single_attempt:
        # SendCommand has no idempotency token. A lost response must not silently
        # submit another deployment; inspect the original request instead.
        environment['AWS_MAX_ATTEMPTS'] = '1'
    result = subprocess.run(['aws', '--region', REGION, *arguments, '--output', 'json'], env=environment, capture_output=True, text=True)
    if result.returncode:
        match = re.search(r'An error occurred \(([^)]+)\)', result.stderr)
        raise DeploymentError(f'{arguments[0]}.{arguments[1]}: {match.group(1) if match else "request_failed"}')
    try:
        return json.loads(result.stdout) if result.stdout.strip() else {}
    except json.JSONDecodeError:
        raise DeploymentError('AWS returned an invalid response') from None


def remote_command(bucket, key, digest, release_id, required_bytes):
    quote = shlex.quote
    return '\n'.join([
        'set -eu', 'umask 077',
        'python3 - <<\'PREFLIGHT\'',
        'import os',
        f'required = {required_bytes}',
        "for path in ['/var/tmp', '/opt/codex-lark-docs/releases']:",
        '    info = os.statvfs(path)',
        "    if info.f_bavail * info.f_frsize < required: raise SystemExit('Insufficient release staging space; no files removed')",
        'PREFLIGHT',
        f'stage=$(mktemp -d /var/tmp/{release_id}.XXXXXX)',
        'archive="$stage/release.tar.gz"', 'script="$stage/deploy.sh"',
        # Only these two files, in this invocation's private mktemp directory,
        # are removed. Persistent data and old releases are never cleaned here.
        "trap 'rm -f -- \"$archive\" \"$script\"; rmdir -- \"$stage\" 2>/dev/null || true' EXIT",
        f'aws s3 cp {quote("s3://" + bucket + "/" + key)} "$archive" --region {REGION} --only-show-errors --no-progress',
        f'printf \'%s  %s\\n\' {quote(digest)} "$archive" | sha256sum -c -',
        'python3 - "$archive" "$script" <<\'EXTRACT\'',
        'import os,sys,tarfile',
        'with tarfile.open(sys.argv[1]) as source:',
        "    matches = [item for item in source.getmembers() if item.name == 'deploy/docs-mcp-remote-deploy.sh']",
        "    if len(matches) != 1 or not matches[0].isfile() or matches[0].size > 131072: raise SystemExit('Invalid deployment entrypoint')",
        "    with os.fdopen(os.open(sys.argv[2], os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'wb') as target:",
        '        target.write(source.extractfile(matches[0]).read())',
        'EXTRACT',
        f'bash "$script" "$archive" {quote(digest)} {quote(release_id)}',
    ])


def deploy(archive, bucket, commit, run_id, attempt, request=aws, now=time.monotonic, sleep=time.sleep):
    archive = Path(archive)
    if not re.fullmatch(r'[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]', bucket) or '..' in bucket:
        raise DeploymentError('Invalid deployment bucket')
    if not re.fullmatch(r'[0-9a-f]{40}', commit) or not re.fullmatch(r'[0-9]{1,24}', run_id) or not re.fullmatch(r'[0-9]{1,6}', attempt):
        raise DeploymentError('Invalid release identity')
    identity = request('sts', 'get-caller-identity')
    if identity.get('Account') != ACCOUNT or not identity.get('Arn', '').startswith(f'arn:aws:sts::{ACCOUNT}:assumed-role/'):
        raise DeploymentError('Use the dedicated GitHub OIDC deployment role, not personal credentials')
    with archive.open('rb') as source:
        digest = hashlib.file_digest(source, 'sha256').hexdigest()
    with tarfile.open(archive) as source:
        unpacked = sum(entry.size for entry in source.getmembers())
        manifest = json.load(source.extractfile('deploy/release-manifest.json'))
    if manifest != {'platform': 'linux', 'arch': 'arm64', 'nodeMajor': 22, 'commit': commit, 'accessTokenTtlSeconds': 86400}:
        raise DeploymentError('Release manifest does not match this deployment')
    release_id = f'docs-{commit}-{run_id}-{attempt}'
    key = f'releases/codex-lark-docs/{release_id}.tar.gz'
    request('s3', 'cp', str(archive), f's3://{bucket}/{key}', '--sse', 'AES256', '--only-show-errors', '--no-progress')
    script = remote_command(bucket, key, digest, release_id, archive.stat().st_size + unpacked + 64 * 1024 * 1024)
    result = request('ssm', 'send-command', '--instance-ids', INSTANCE, '--document-name', 'AWS-RunShellScript',
                     '--comment', f'codex-lark docs {commit}', '--parameters', json.dumps({'commands': [script], 'executionTimeout': ['900']}), single_attempt=True)
    command_id = result['Command']['CommandId']
    print(json.dumps({'deploymentSubmitted': True, 'commandId': command_id, 'releaseId': release_id}), flush=True)
    started = now()
    while now() - started < 1200:
        try:
            invocation = request('ssm', 'get-command-invocation', '--command-id', command_id, '--instance-id', INSTANCE,
                                 '--query', '{Status:Status,ResponseCode:ResponseCode}')
        except DeploymentError as error:
            if 'InvocationDoesNotExist' not in str(error) or now() - started > 30:
                raise
            sleep(3)
            continue
        status = invocation.get('Status')
        if status == 'Success' and invocation.get('ResponseCode') == 0:
            return {'deploymentVerified': True, 'commandId': command_id, 'releaseId': release_id, 'commit': commit}
        if status not in ('Pending', 'InProgress', 'Delayed'):
            raise DeploymentError(f'Deployment command {command_id} ended with {status}; raw remote output is not logged')
        sleep(5)
    raise DeploymentError(f'Deployment result unknown for {command_id}; do not automatically resubmit')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('archive', 'bucket', 'commit', 'run-id', 'attempt'):
        parser.add_argument('--' + name, required=True)
    args = parser.parse_args()
    if os.environ.get('GITHUB_ACTIONS') != 'true' or os.environ.get('GITHUB_REPOSITORY') != REPOSITORY or os.environ.get('GITHUB_REF') != 'refs/heads/main' or os.environ.get('GITHUB_EVENT_NAME') not in ('push', 'workflow_dispatch') or os.environ.get('GITHUB_SHA') != args.commit:
        raise DeploymentError('Deploy only from this repository main-branch Action')
    result = deploy(args.archive, args.bucket, args.commit, args.run_id, args.attempt)
    print(json.dumps(result))
    if os.environ.get('GITHUB_STEP_SUMMARY'):
        with open(os.environ['GITHUB_STEP_SUMMARY'], 'a') as summary:
            summary.write(f"## Docs MCP deployment verified\n\nCommit: `{result['commit']}`\n\nRelease: `{result['releaseId']}`\n\nSSM command: `{result['commandId']}`\n")


if __name__ == '__main__':
    try:
        main()
    except (DeploymentError, OSError, tarfile.TarError, ValueError, KeyError):
        import sys
        # Never serialize AWS response objects, environment variables or command
        # output. DeploymentError messages are assembled solely from safe fields.
        error = sys.exception()
        print(str(error) if isinstance(error, DeploymentError) else 'Release deployment failed validation or execution', file=sys.stderr)
        sys.exit(1)
