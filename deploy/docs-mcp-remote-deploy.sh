#!/usr/bin/env bash
# Run on the existing MCP host after transferring a release archive.
# Usage: sudo bash docs-mcp-remote-deploy.sh ARCHIVE SHA256 RELEASE_ID
# Credentials and persistent state are provisioned separately, never overwritten here.
set -euo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
[[ ${EUID} -eq 0 && $# -eq 3 ]] || { echo 'Root and ARCHIVE SHA256 RELEASE_ID are required.' >&2; exit 1; }
archive=$1 digest=$2 release_id=$3
[[ "$digest" =~ ^[a-f0-9]{64}$ && "$release_id" =~ ^[a-zA-Z0-9_-]+$ ]] || exit 1
printf '%s  %s\n' "$digest" "$archive" | sha256sum -c -
node -e 'const [major,minor]=process.versions.node.split(".").map(Number); if(major<22 || (major===22 && minor<18)) process.exit(1)'
if ! id codex-lark-docs >/dev/null 2>&1; then
  useradd --system --user-group --home-dir /var/lib/codex-lark-docs --no-create-home --shell /usr/sbin/nologin codex-lark-docs
fi
install -d -o root -g root -m 755 /opt/codex-lark-docs /opt/codex-lark-docs/releases
install -d -o codex-lark-docs -g codex-lark-docs -m 700 /var/lib/codex-lark-docs
install -d -o root -g codex-lark-docs -m 750 /etc/codex-lark-docs
[[ -f /etc/codex-lark-docs/storage.key && -f /etc/codex-lark-docs/service.env ]] || {
  echo 'Provision the private storage key and service.env before deploying.' >&2; exit 1;
}
release="/opt/codex-lark-docs/releases/$release_id"
[[ ! -e "$release" ]] || { echo 'Release already exists; refusing to overwrite.' >&2; exit 1; }
install -d -o root -g root -m 755 "$release"
# Reject archive traversal and links before extracting root-owned release files.
python3 - "$archive" <<'PY'
import pathlib,sys,tarfile
with tarfile.open(sys.argv[1]) as source:
    for entry in source.getmembers():
        p=pathlib.PurePosixPath(entry.name)
        if p.is_absolute() or '..' in p.parts or entry.issym() or entry.islnk() or not (entry.isfile() or entry.isdir()):
            raise SystemExit('Unsafe release archive')
PY
tar --no-same-owner -xzf "$archive" -C "$release"
cd "$release"
python3 - <<'PY'
from pathlib import Path
p=Path('package-lock.json')
p.write_text(p.read_text().replace('https://registry.npmmirror.com/','https://registry.npmjs.org/'))
PY
NODE_OPTIONS=--max-old-space-size=192 npm ci --omit=dev --no-audit --no-fund --registry=https://registry.npmjs.org > /var/log/codex-lark-docs-install.log 2>&1
install -o root -g root -m 644 deploy/docs-mcp.service /etc/systemd/system/codex-lark-docs.service
previous=$(readlink -f /opt/codex-lark-docs/current 2>/dev/null || true)
ln -s "$release" /opt/codex-lark-docs/current.next
mv -Tf /opt/codex-lark-docs/current.next /opt/codex-lark-docs/current
systemctl daemon-reload
systemctl enable codex-lark-docs
systemctl restart codex-lark-docs
healthy=false
for attempt in $(seq 1 20); do
  if systemctl is-active --quiet codex-lark-docs && curl --silent --fail http://127.0.0.1:9176/healthz >/dev/null; then healthy=true; break; fi
  sleep 1
done
if [[ "$healthy" != true ]]; then
  if [[ -n "$previous" && -d "$previous" ]]; then
    ln -s "$previous" /opt/codex-lark-docs/current.rollback
    mv -Tf /opt/codex-lark-docs/current.rollback /opt/codex-lark-docs/current
    systemctl restart codex-lark-docs || true
  else
    systemctl stop codex-lark-docs
  fi
  echo 'Docs service health failed; previous release restored when available. State/key preserved.' >&2
  exit 1
fi
printf '%s\n' 'Docs MCP release healthy; existing management MCP/proxy were not restarted.'
