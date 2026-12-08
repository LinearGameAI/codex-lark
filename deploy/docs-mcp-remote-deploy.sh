#!/usr/bin/env bash
# Upgrade the provisioned docs service only. Never provision credentials or users.
# Usage: sudo bash docs-mcp-remote-deploy.sh ARCHIVE SHA256 RELEASE_ID
set -Eeuo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
readonly ROOT_UID=0
readonly BASE=/opt/codex-lark-docs
readonly CONFIG_DIR=/etc/codex-lark-docs
readonly STATE_DIR=/var/lib/codex-lark-docs
readonly LOCK_DIR=/run/lock/codex-lark-docs
readonly PROC_ROOT=/proc
readonly MIN_FREE_BYTES=268435456
readonly MIN_FREE_INODES=2048
readonly SERVICE=codex-lark-docs.service
stage() { printf 'docs-deploy: %s\n' "$1"; }
fail() { stage "$1" >&2; exit 1; }
[[ ${EUID} -eq ${ROOT_UID} && $# -eq 3 ]] || fail invalid_invocation
archive=$1 digest=$2 release_id=$3
[[ "$digest" =~ ^[a-f0-9]{64}$ && "$release_id" =~ ^[a-zA-Z0-9_-]{1,100}$ ]] || fail invalid_arguments

# These are fixed production paths, not environment-controlled deployment roots.
# Validate without reading the private environment file, key or state database.
python3 - "$ROOT_UID" "$BASE" "$CONFIG_DIR" "$STATE_DIR" "$LOCK_DIR" <<'PY' >/dev/null 2>&1 || fail unsafe_provisioning
import os,pathlib,stat,sys
uid=int(sys.argv[1]);base,config,state,lock=map(pathlib.Path,sys.argv[2:])
def directory(path,root=True,private=False):
    value=path.lstat()
    if not stat.S_ISDIR(value.st_mode) or stat.S_ISLNK(value.st_mode) or (root and value.st_uid!=uid) or (root and value.st_mode&0o022) or (private and value.st_mode&0o077):raise SystemExit(1)
for path in (base,base/'releases',config):directory(path)
directory(state,root=False,private=True)
for name in ('service.env','storage.key'):
    value=(config/name).lstat()
    if not stat.S_ISREG(value.st_mode) or value.st_uid!=uid or value.st_mode&0o007 or value.st_mode&0o022:raise SystemExit(1)
if not lock.exists() and not lock.is_symlink():lock.mkdir(mode=0o700)
directory(lock,private=True)
path=lock/'deploy.lock'
if path.exists() or path.is_symlink():
    value=path.lstat()
    if not stat.S_ISREG(value.st_mode) or value.st_uid!=uid or value.st_mode&0o077:raise SystemExit(1)
PY
umask 077
{ exec 9>"$LOCK_DIR/deploy.lock"; } 2>/dev/null || fail lock_open_failed
flock -w 30 9 >/dev/null 2>&1 || fail deployment_busy
umask 022
[[ $(systemctl show "$SERVICE" -p LoadState --value 2>/dev/null) == loaded ]] || fail service_not_provisioned
[[ $(systemctl show "$SERVICE" -p User --value 2>/dev/null) == codex-lark-docs ]] || fail unexpected_service_user
[[ $(systemctl show "$SERVICE" -p WorkingDirectory --value 2>/dev/null) == "$BASE/current" ]] || fail unexpected_service_directory
id -u codex-lark-docs >/dev/null 2>&1 || fail service_user_missing
node --input-type=module -e 'const [major,minor]=process.versions.node.split(".").map(Number);if(process.platform!=="linux"||process.arch!=="arm64"||major!==22||minor<18)process.exit(1)' >/dev/null 2>&1 || fail incompatible_runtime
previous=$(python3 - "$ROOT_UID" "$BASE" 2>/dev/null <<'PY'
import os,pathlib,stat,sys
uid=int(sys.argv[1]);base=pathlib.Path(sys.argv[2]);current=base/'current'
if not current.is_symlink():raise SystemExit(1)
previous=current.resolve(strict=True);parent=(base/'releases').resolve(strict=True)
if previous.parent!=parent or not previous.is_dir() or previous.is_symlink():raise SystemExit(1)
value=previous.stat()
if value.st_uid!=uid or value.st_mode&0o022:raise SystemExit(1)
print(previous)
PY
) || fail invalid_previous_release
get_pid() {
  local value
  value=$(systemctl show "$1" -p MainPID --value 2>/dev/null) || return 1
  [[ "$value" =~ ^[1-9][0-9]*$ ]] || return 1
  printf '%s' "$value"
}
old_admin_pid=$(get_pid yoroll-admin-mcp.service) || fail legacy_service_not_running
old_caddy_pid=$(get_pid caddy.service) || fail proxy_not_running
release="$BASE/releases/$release_id"
[[ ! -e "$release" && ! -L "$release" ]] || fail release_exists
stage validating_archive
# Bound extraction, reject all links, and reserve filesystem space/inodes first.
python3 - "$ROOT_UID" "$archive" "$digest" "$release" "$MIN_FREE_BYTES" "$MIN_FREE_INODES" <<'PY' >/dev/null 2>&1 || fail archive_or_capacity_invalid
import hashlib,json,os,pathlib,re,shutil,stat,sys,tarfile
uid=int(sys.argv[1]);archive=pathlib.Path(sys.argv[2]);digest=sys.argv[3];release=pathlib.Path(sys.argv[4]);reserve=int(sys.argv[5]);inode_reserve=int(sys.argv[6])
value=archive.lstat()
if not stat.S_ISREG(value.st_mode) or value.st_uid!=uid or value.st_mode&0o022:raise SystemExit(1)
hash_value=hashlib.sha256()
with archive.open('rb') as source:
    for chunk in iter(lambda:source.read(1024*1024),b''):hash_value.update(chunk)
if hash_value.hexdigest()!=digest:raise SystemExit(1)
required={'package.json','package-lock.json','dist/docs-mcp/index.js','dist/docs-mcp/auth.js','deploy/docs-mcp-remote-deploy.sh','deploy/docs-mcp-smoke.mjs','deploy/release-manifest.json'}
allowed_deploy={'deploy/docs-mcp-remote-deploy.sh','deploy/docs-mcp-smoke.mjs','deploy/release-manifest.json'}
with tarfile.open(archive,'r:gz') as source:
    entries=[];names=set();files=set();total=0
    for entry in source:
        name=entry.name.rstrip('/') if entry.isdir() else entry.name
        path=pathlib.PurePosixPath(name)
        if not name or '\\' in name or path.is_absolute() or any(part in ('','.', '..') for part in name.split('/')) or path.as_posix()!=name:raise SystemExit(1)
        if name in names or not (entry.isfile() or entry.isdir()) or entry.issym() or entry.islnk() or entry.size<0:raise SystemExit(1)
        if name in ('dist','node_modules','deploy'):
            if not entry.isdir():raise SystemExit(1)
        elif not (name in ('package.json','package-lock.json') or name in allowed_deploy or name.startswith('dist/') or name.startswith('node_modules/')):raise SystemExit(1)
        elif name in ({'package.json','package-lock.json'}|allowed_deploy) and not entry.isfile():raise SystemExit(1)
        names.add(name);entries.append((entry,path))
        if entry.isfile():files.add(name);total+=entry.size
        if len(entries)>100000 or total>2*1024**3:raise SystemExit(1)
    if not required.issubset(files) or not any(name.startswith('node_modules/') for name in files):raise SystemExit(1)
    for _,path in entries:
        if any(parent.as_posix() in files for parent in path.parents if parent.as_posix()!='.'):raise SystemExit(1)
    manifest_entry=source.getmember('deploy/release-manifest.json')
    if manifest_entry.size>4096:raise SystemExit(1)
    manifest=json.load(source.extractfile(manifest_entry))
    if set(manifest)!= {'commit','platform','arch','nodeMajor','accessTokenTtlSeconds'} or not isinstance(manifest['commit'],str) or not re.fullmatch('[a-f0-9]{40}',manifest['commit']) or manifest['platform']!='linux' or manifest['arch']!='arm64' or manifest['nodeMajor']!=22 or manifest['accessTokenTtlSeconds']!=86400:raise SystemExit(1)
    package_entry=source.getmember('package.json')
    if package_entry.size>1024*1024:raise SystemExit(1)
    package=json.load(source.extractfile(package_entry))
    if package.get('name')!='codex-lark' or package.get('type')!='module':raise SystemExit(1)
    usage=shutil.disk_usage(release.parent);fs=os.statvfs(release.parent)
    if usage.free<total+reserve or fs.f_favail<len(entries)+inode_reserve:raise SystemExit(1)
    release.mkdir(mode=0o755)
    for entry,path in entries:
        destination=release.joinpath(*path.parts)
        if entry.isdir():destination.mkdir(parents=True,exist_ok=True,mode=0o755)
        else:
            destination.parent.mkdir(parents=True,exist_ok=True,mode=0o755)
            flags=os.O_WRONLY|os.O_CREAT|os.O_EXCL|getattr(os,'O_NOFOLLOW',0)
            descriptor=os.open(destination,flags,0o755 if entry.mode&0o111 else 0o644)
            with os.fdopen(descriptor,'wb') as output,source.extractfile(entry) as data:shutil.copyfileobj(data,output,1024*1024)
PY
stage archive_verified
cd "$release" >/dev/null 2>&1 || fail release_directory_unavailable
runuser -u codex-lark-docs -- node --max-old-space-size=128 deploy/docs-mcp-smoke.mjs >/dev/null 2>&1 || fail release_smoke_failed
stage token_ttl_24h_verified
current_target() { python3 - "$BASE/current" <<'PY'
import pathlib,sys
try:print(pathlib.Path(sys.argv[1]).resolve(strict=True))
except (OSError,RuntimeError):raise SystemExit(1)
PY
}
legacy_unchanged() {
  [[ $(get_pid yoroll-admin-mcp.service) == "$old_admin_pid" && $(get_pid caddy.service) == "$old_caddy_pid" ]]
}
[[ $(current_target) == "$previous" ]] || fail baseline_changed
legacy_unchanged || fail legacy_service_changed
switched=false
committed=false
finish() {
  local status=$?
  trap - EXIT ERR INT TERM
  if [[ "$switched" == true && "$committed" != true ]]; then
    if [[ $(current_target 2>/dev/null || true) == "$release" ]]; then
      local rollback="$BASE/.current-rollback-$release_id-$$"
      if ln -s "$previous" "$rollback" 2>/dev/null && mv -Tf "$rollback" "$BASE/current" 2>/dev/null; then
        if systemctl restart "$SERVICE" >/dev/null 2>&1; then stage rolled_back; else stage rollback_restart_failed >&2; fi
      else stage rollback_switch_failed >&2; fi
    else stage rollback_skipped_current_changed >&2; fi
  fi
  exit "$status"
}
trap finish EXIT
trap 'stage unexpected_failure >&2; exit 1' ERR
trap 'stage interrupted >&2; exit 1' INT TERM
next="$BASE/.current-next-$release_id-$$"
ln -s "$release" "$next" 2>/dev/null || fail switch_link_failed
switched=true
mv -Tf "$next" "$BASE/current" 2>/dev/null || fail switch_failed
stage restarting_docs
systemctl restart "$SERVICE" >/dev/null 2>&1 || fail restart_failed
healthy=false
for attempt in $(seq 1 20); do
  pid=$(get_pid "$SERVICE" || true)
  if [[ -n "$pid" ]] && systemctl is-active --quiet "$SERVICE" >/dev/null 2>&1 \
    && python3 - "$PROC_ROOT/$pid/cwd" "$release" <<'PY' >/dev/null 2>&1 \
    && curl --silent --show-error --fail --max-time 5 http://127.0.0.1:9176/healthz 2>/dev/null | python3 -c 'import json,sys;v=json.load(sys.stdin);sys.exit(0 if v.get("status")=="ok" and v.get("service")=="codex-lark-docs" else 1)' >/dev/null 2>&1; then
import os,sys
if os.path.realpath(sys.argv[1])!=sys.argv[2]:raise SystemExit(1)
PY
    healthy=true; break
  fi
  sleep 1
done
[[ "$healthy" == true ]] || fail health_or_process_failed
anonymous_status=$(curl --silent --show-error --max-time 10 --output /dev/null --write-out '%{http_code}' --request POST --header 'Content-Type: application/json' --header 'Accept: application/json, text/event-stream' --data '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' http://127.0.0.1:9176/lark/mcp 2>/dev/null) || fail anonymous_check_failed
[[ "$anonymous_status" == 401 ]] || fail anonymous_access_not_denied
legacy_unchanged || fail legacy_service_changed
committed=true
stage healthy_legacy_unchanged
