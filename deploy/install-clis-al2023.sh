#!/usr/bin/env bash
# Root-only, additive developer CLI setup for Amazon Linux 2023 x86_64.
# Does not copy credentials, touch /data, start services, or change Docker/AWS.
set -Eeuo pipefail
umask 022

[[ ${EUID} -eq 0 ]] || { echo 'Run as root.' >&2; exit 1; }
source /etc/os-release
[[ ${ID} == amzn && ${VERSION_ID} == 2023 && $(uname -m) == x86_64 ]] || {
  echo 'This installer only supports Amazon Linux 2023 x86_64.' >&2; exit 1;
}
[[ $(/usr/local/bin/node --version) == v22.23.4 ]] || {
  echo 'Install Node.js v22.23.4 in /usr/local first.' >&2; exit 1;
}
id codex >/dev/null 2>&1 || { echo 'Create the codex user first.' >&2; exit 1; }
export PATH=/usr/local/bin:/usr/bin:/bin
export npm_config_registry=https://registry.npmjs.org
export npm_config_audit=false npm_config_fund=false
export COREPACK_HOME=/opt/corepack-cache COREPACK_ENABLE_DOWNLOAD_PROMPT=0

log=/var/log/codex-lark-cli-install.log
touch "$log"; chmod 640 "$log"
exec 3>&1
exec >>"$log" 2>&1
say() { printf '%s\n' "$*"; printf '%s\n' "$*" >&3; }
trap 'status=$?; printf "CLI installation failed at line %s (exit %s); see %s\n" "$LINENO" "$status" "$log" >&3; exit "$status"' ERR
cli_tmp=$(mktemp -d /tmp/codex-cli-install.XXXXXXXX)
trap 'rm -rf -- "$cli_tmp"' EXIT
install -d -m 755 /opt/codex-cli /usr/local/bin "$COREPACK_HOME"
missing=()

download() {
  curl --fail --show-error --silent --location --retry 3 \
    --connect-timeout 20 --max-time 900 "$1" --output "$2"
}

# Only replace links already owned by this installer; never clobber unrelated bins.
link_cli() {
  local target=$1 name=$2 link="/usr/local/bin/$2" previous
  if [[ -e "$link" || -L "$link" ]]; then
    previous=$(readlink "$link" || true)
    [[ "$previous" == "$target" ]] && return
    [[ "$previous" == /opt/codex-cli/* ]] || {
      echo "Refusing to overwrite existing $link" >&2; return 1;
    }
    ln -sfn -- "$target" "$link"
  else
    ln -s -- "$target" "$link"
  fi
}

# Unavailable optional AL2023 packages are recorded, never silently called installed.
optional_package() {
  local package=$1
  if rpm -q "$package" >/dev/null 2>&1; then return 0; fi
  if dnf -q list --available "$package" >/dev/null 2>&1; then
    dnf -y install "$package"
  else
    missing+=("package:$package")
    printf 'Optional package unavailable: %s\n' "$package"
  fi
}

say 'Installing AL2023 development packages (existing services are not restarted).'
dnf -y install git git-lfs jq rsync vim-enhanced \
  pkgconf-pkg-config gettext openssl xz lz4 python3-pip \
  python3.12 python3.12-pip \
  gcc gcc-c++ make tar gzip unzip sudo
if ! command -v curl >/dev/null 2>&1; then dnf -y install curl-minimal; fi
optional_package python3-wheel
optional_package brotli
optional_package docbook-style-xsl
optional_package docbook-dtds

say 'Installing verified Go 1.27.3 and GitHub CLI 2.103.3.'
download 'https://go.dev/dl/?mode=json&include=all' "$cli_tmp/go-releases.json"
read -r go_archive go_checksum < <(python3 - "$cli_tmp/go-releases.json" <<'PY'
import json, re, sys
for release in json.load(open(sys.argv[1])):
    if release.get('version') != 'go1.27.3':
        continue
    for item in release.get('files', []):
        if item.get('os') == 'linux' and item.get('arch') == 'amd64' and item.get('kind') == 'archive':
            name, digest = item['filename'], item['sha256']
            if not re.fullmatch(r'go1\.27\.3\.linux-amd64\.tar\.gz', name) or not re.fullmatch(r'[0-9a-f]{64}', digest):
                raise SystemExit('Invalid Go release metadata')
            print(name, digest)
            raise SystemExit(0)
raise SystemExit('Official Go 1.27.3 linux-amd64 release not found')
PY
)
download "https://go.dev/dl/$go_archive" "$cli_tmp/$go_archive"
printf '%s  %s\n' "$go_checksum" "$cli_tmp/$go_archive" | sha256sum --check --strict -
go_prefix=/opt/codex-cli/go1.27.3
if [[ ! -d "$go_prefix" ]]; then
  mkdir "$cli_tmp/go-install"
  tar -xzf "$cli_tmp/$go_archive" -C "$cli_tmp/go-install"
  mv "$cli_tmp/go-install/go" "$go_prefix"
fi
[[ $("$go_prefix/bin/go" version) == 'go version go1.27.3 linux/amd64' ]]
link_cli "$go_prefix/bin/go" go
link_cli "$go_prefix/bin/gofmt" gofmt

gh_archive=gh_2.103.3_linux_amd64.tar.gz
download "https://github.com/cli/cli/releases/download/v2.103.3/$gh_archive" "$cli_tmp/$gh_archive"
download 'https://github.com/cli/cli/releases/download/v2.103.3/gh_2.103.3_checksums.txt' "$cli_tmp/gh-checksums.txt"
gh_checksum=$(awk -v name="$gh_archive" '$2 == name {print $1}' "$cli_tmp/gh-checksums.txt")
[[ "$gh_checksum" =~ ^[0-9a-f]{64}$ ]]
printf '%s  %s\n' "$gh_checksum" "$cli_tmp/$gh_archive" | sha256sum --check --strict -
gh_prefix=/opt/codex-cli/gh-2.103.3
if [[ ! -d "$gh_prefix" ]]; then
  tar -xzf "$cli_tmp/$gh_archive" -C "$cli_tmp"
  mv "$cli_tmp/gh_2.103.3_linux_amd64" "$gh_prefix"
fi
link_cli "$gh_prefix/bin/gh" gh

say 'Installing Volta 1.1.1 without replacing the service Node runtime.'
download 'https://github.com/volta-cli/volta/releases/download/v1.1.1/volta-1.1.1-linux.tar.gz' "$cli_tmp/volta.tar.gz"
# Pinned from the official release downloaded and verified during this deployment.
printf '%s  %s\n' ab14e5d50ef836f8f43b56323cfbe7ba95a004bad05450b453c5b06a0b433d7b "$cli_tmp/volta.tar.gz" | sha256sum --check --strict -
volta_prefix=/opt/codex-cli/volta-1.1.1
if [[ ! -d "$volta_prefix" ]]; then
  mkdir "$volta_prefix"
  tar -xzf "$cli_tmp/volta.tar.gz" -C "$volta_prefix"
fi
link_cli "$volta_prefix/volta" volta

say 'Installing shared Node CLIs and cached pnpm/Yarn.'
npm install --global --no-audit --no-fund \
  @openai/codex@0.170.0 corepack@0.36.0 typescript@5.4.5 \
  whistle@2.9.72
if ! command -v rg >/dev/null 2>&1; then
  # AL2023 has no ripgrep RPM. Reuse the Linux rg shipped in the pinned official
  # Codex npm package (whose platform payload is verified by npm integrity).
  npm_global_root=$(npm root --global)
  while IFS= read -r -d '' candidate; do
    if "$candidate" --version >/dev/null 2>&1; then
      link_cli "$candidate" rg
      break
    fi
  done < <(find "$npm_global_root/@openai" -type f -name rg -executable -print0)
  command -v rg >/dev/null 2>&1 || { echo 'Pinned Codex package did not contain a usable Linux rg.' >&2; exit 1; }
fi
corepack install --global pnpm@9.12.2 yarn@1.22.22
corepack enable --install-directory /usr/local/bin
chmod -R a+rX "$COREPACK_HOME"
cat >/etc/profile.d/codex-corepack.sh <<'EOF'
export COREPACK_HOME=/opt/corepack-cache
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
EOF
chmod 644 /etc/profile.d/codex-corepack.sh

# systemd does not read profile.d. Prime codex's default Linux cache too, without
# overwriting any existing cache or shell bin directories. No credential is read.
codex_home=$(getent passwd codex | cut -d: -f6)
[[ -n "$codex_home" && "$codex_home" == /* ]]
sudo -u codex -H env PATH="$PATH" COREPACK_HOME="$codex_home/.cache/node/corepack" \
  COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack install --global pnpm@9.12.2 yarn@1.22.22

say 'Installing Go development CLIs (no daemon is started).'
export GOTOOLCHAIN=local GOBIN=/usr/local/bin
# AWS-RunShellScript may omit HOME. Keep installation caches explicit instead of
# depending on the SSM agent's environment; interactive users retain their own Go cache.
export GOPATH=/opt/codex-cli/go-build GOMODCACHE=/opt/codex-cli/go-build/pkg/mod GOCACHE=/opt/codex-cli/go-build/cache
go install honnef.co/go/tools/cmd/staticcheck@v0.8.2
go install github.com/swaggo/swag/cmd/swag@v1.16.6
go install github.com/cpuguy83/go-md2man/v2@v2.0.7

say 'Installing verified official VS Code CLI (no tunnel is started).'
download 'https://update.code.visualstudio.com/api/update/cli-linux-x64/stable/latest' "$cli_tmp/code-release.json"
read -r code_url code_checksum code_version < <(python3 - "$cli_tmp/code-release.json" <<'PY'
import json, re, sys
d = json.load(open(sys.argv[1]))
if not str(d.get('url', '')).startswith('https://') or not re.fullmatch(r'[0-9a-f]{64}', d.get('sha256hash', '')) or not re.fullmatch(r'[0-9a-f]{40}', d.get('version', '')):
    raise SystemExit('Invalid official VS Code CLI release metadata')
print(d['url'], d['sha256hash'], d['version'])
PY
)
download "$code_url" "$cli_tmp/code.tar.gz"
printf '%s  %s\n' "$code_checksum" "$cli_tmp/code.tar.gz" | sha256sum --check --strict -
code_prefix="/opt/codex-cli/vscode-$code_version"
if [[ ! -d "$code_prefix" ]]; then
  mkdir "$code_prefix"
  tar -xzf "$cli_tmp/code.tar.gz" -C "$code_prefix"
fi
[[ -x "$code_prefix/code" ]]
link_cli "$code_prefix/code" code

say 'Verifying shared CLIs as the codex service user.'
sudo -u codex -H env -u COREPACK_HOME -u XDG_CACHE_HOME PATH="$PATH" bash --noprofile --norc -c '
  set -e
  node --version; npm --version; codex --version; gh --version; volta --version
  pnpm --version; yarn --version; tsc --version
  go version; staticcheck -version; swag --version
  git-lfs --version; rg --version; jq --version
  python3 --version; python3.12 --version; python3.12 -m pip --version
  aws --version; code --version
  command -v whistle w2 wproxy go-md2man
'
if ((${#missing[@]})); then
  printf 'Optional tools/packages not installed: %s\n' "${missing[*]}" | tee /opt/codex-cli/missing-optional.txt
  say "CLI setup complete with optional omissions: ${missing[*]}; see $log"
else
  printf 'None\n' >/opt/codex-cli/missing-optional.txt
  say "CLI setup complete; see $log"
fi
say 'Credentials were not copied. Codex, GitHub and VS Code require separate user authorization.'
