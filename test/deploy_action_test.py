from contextlib import redirect_stdout
import importlib.util
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest
import subprocess


spec = importlib.util.spec_from_file_location('docs_action', Path(__file__).resolve().parents[1] / 'deploy' / 'docs-mcp-action-deploy.py')
action = importlib.util.module_from_spec(spec)
spec.loader.exec_module(action)
SHA = 'b' * 40


class FakeAWS:
    def __init__(self, statuses=None, send_fails=False, personal=False):
        self.statuses = list(statuses or ['Success'])
        self.calls = []
        self.send_fails = send_fails
        self.personal = personal

    def __call__(self, *args, **options):
        self.calls.append((args, options))
        service, operation = args[:2]
        if service == 'sts':
            return {'Account': action.ACCOUNT, 'Arn': f'arn:aws:{"iam" if self.personal else "sts"}::{action.ACCOUNT}:{"user/person" if self.personal else "assumed-role/docs-deployer/test"}'}
        if service == 's3':
            return {}
        if operation == 'send-command':
            if self.send_fails:
                raise action.DeploymentError('send-command: request outcome unknown')
            return {'Command': {'CommandId': 'test-command-id'}}
        if operation == 'get-command-invocation':
            status = self.statuses.pop(0) if len(self.statuses) > 1 else self.statuses[0]
            return {'Status': status, 'ResponseCode': 0 if status == 'Success' else 1,
                    'StandardOutputContent': 'private-document-and-token-must-not-be-logged'}
        raise AssertionError('Unexpected cloud operation')


class ActionTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.archive = Path(self.temporary.name) / 'release.tar.gz'
        manifest = {'platform': 'linux', 'arch': 'arm64', 'nodeMajor': 22, 'commit': SHA, 'accessTokenTtlSeconds': 86400}
        payload = json.dumps(manifest).encode()
        with tarfile.open(self.archive, 'w:gz') as archive:
            entry = tarfile.TarInfo('deploy/release-manifest.json')
            entry.size = len(payload)
            archive.addfile(entry, io.BytesIO(payload))
        self.elapsed = 0

    def sleep(self, delay):
        self.elapsed += delay

    def deploy(self, cloud):
        return action.deploy(self.archive, 'docs-release-bucket', SHA, '123', '1', request=cloud,
                             now=lambda: self.elapsed, sleep=self.sleep)

    def test_single_submission_scoped_artifact_and_only_safe_status_logged(self):
        cloud = FakeAWS(['Pending', 'InProgress', 'Success'])
        logged = io.StringIO()
        with redirect_stdout(logged):
            result = self.deploy(cloud)
        self.assertTrue(result['deploymentVerified'])
        self.assertNotIn('private-document', logged.getvalue())
        sends = [call for call in cloud.calls if call[0][:2] == ('ssm', 'send-command')]
        self.assertEqual(len(sends), 1)
        self.assertTrue(sends[0][1]['single_attempt'])
        args = sends[0][0]
        self.assertIn(action.INSTANCE, args)
        script = json.loads(args[args.index('--parameters') + 1])['commands'][0]
        self.assertIn(f'releases/codex-lark-docs/docs-{SHA}-123-1.tar.gz', script)
        self.assertIn('sha256sum -c -', script)
        self.assertNotIn('secretsmanager', script)
        parsed = subprocess.run(['bash', '-n'], input=script, text=True, capture_output=True)
        self.assertEqual(parsed.returncode, 0, parsed.stderr)
        reads = [call[0] for call in cloud.calls if call[0][:2] == ('ssm', 'get-command-invocation')]
        self.assertTrue(all('--query' in call for call in reads))

    def test_unknown_submission_failed_remote_and_poll_timeout_never_resubmit(self):
        for cloud in [FakeAWS(send_fails=True), FakeAWS(['Failed']), FakeAWS(['InProgress'])]:
            self.elapsed = 0
            with redirect_stdout(io.StringIO()), self.assertRaises(action.DeploymentError) as error:
                self.deploy(cloud)
            self.assertNotIn('private-document', str(error.exception))
            self.assertEqual(sum(call[0][:2] == ('ssm', 'send-command') for call in cloud.calls), 1)

    def test_personal_identity_and_shell_injection_inputs_never_deploy(self):
        cloud = FakeAWS(personal=True)
        with self.assertRaises(action.DeploymentError):
            self.deploy(cloud)
        self.assertEqual(len(cloud.calls), 1)
        for bucket, commit, run in [('bucket; touch /tmp/not-allowed', SHA, '123'), ('valid-bucket', 'main', '123'), ('valid-bucket', SHA, '$(id)')]:
            cloud = FakeAWS()
            with self.assertRaises(action.DeploymentError):
                action.deploy(self.archive, bucket, commit, run, '1', request=cloud)
            self.assertEqual(cloud.calls, [])


if __name__ == '__main__':
    unittest.main()
