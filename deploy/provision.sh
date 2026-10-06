#!/bin/bash
# provision.sh - prepare the fresh Debian 13 e2-micro for the Signal hub.
# Run ON THE VM over IAP SSH, as root, one phase at a time (X5-ANTHONY-STEPS.md):
#
#   sudo bash provision.sh base     packages, swap, timezone, security updates,
#                                   Temurin 25 JRE, Node 24, signal-cli (pinned),
#                                   tesseract, qrencode, age, user signalhub
#   sudo bash provision.sh keys     read-only GitHub deploy keys (prints the PUBLIC
#                                   keys to add) and the backup encryption key
#   sudo bash provision.sh deploy   clone or update the two repos into /opt/signal-hub,
#                                   then run deploy/install.sh
#
# Idempotent: every phase can be re-run. Never prints a secret.

set -euo pipefail
PHASE="${1:-}"
SIGNAL_CLI_VERSION="${SIGNAL_CLI_VERSION:-0.14.5}"   # same version the Mac runs; pin, do not float
BRANCH="${BRANCH:-main}"
OWNER="lovelaceaml-hub"
OPT=/opt/signal-hub
ETC=/etc/signal-hub
DATA=/var/lib/signal-hub
# GitHub's published SSH host key fingerprint (docs: "GitHub's SSH key fingerprints").
GITHUB_ED25519_FP="SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU"

say() { echo; echo "== $*"; }
[ "$(id -u)" -eq 0 ] || { echo "run with sudo" >&2; exit 2; }
export DEBIAN_FRONTEND=noninteractive

phase_base() {
  say "packages"
  apt-get update -q
  apt-get install -y -q ca-certificates curl gnupg git jq tmux qrencode tesseract-ocr tesseract-ocr-eng \
    age unattended-upgrades apt-listchanges openssl needrestart >/dev/null

  say "timezone America/Los_Angeles"
  timedatectl set-timezone America/Los_Angeles

  say "2 GB swap"
  if ! swapon --show=NAME --noheadings | grep -q '^/swapfile$'; then
    [ -f /swapfile ] || { fallocate -l 2G /swapfile; chmod 600 /swapfile; mkswap /swapfile >/dev/null; }
    swapon /swapfile
    grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  fi
  echo 'vm.swappiness=10' > /etc/sysctl.d/90-signal-hub.conf
  sysctl -q -p /etc/sysctl.d/90-signal-hub.conf

  say "security updates, automatic reboot at 03:30 Pacific"
  cat > /etc/apt/apt.conf.d/52signal-hub <<'CONF'
Unattended-Upgrade::Origins-Pattern {
        "origin=Debian,codename=${distro_codename},label=Debian";
        "origin=Debian,codename=${distro_codename}-security,label=Debian-Security";
        "origin=Debian,codename=${distro_codename}-updates";
};
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "03:30";
Unattended-Upgrade::Remove-Unused-Dependencies "true";
CONF
  cat > /etc/apt/apt.conf.d/20auto-upgrades <<'CONF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
CONF
  systemctl enable --now unattended-upgrades >/dev/null

  say "Temurin 25 JRE (Adoptium apt repository)"
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://packages.adoptium.net/artifactory/api/gpg/key/public | gpg --dearmor --yes -o /etc/apt/keyrings/adoptium.gpg
  CODENAME="$(. /etc/os-release; echo "$VERSION_CODENAME")"
  if ! curl -fsI "https://packages.adoptium.net/artifactory/deb/dists/$CODENAME/Release" >/dev/null 2>&1; then
    echo "   Adoptium has no '$CODENAME' suite yet; using bookworm packages (same JRE build)"
    CODENAME=bookworm
  fi
  echo "deb [signed-by=/etc/apt/keyrings/adoptium.gpg] https://packages.adoptium.net/artifactory/deb $CODENAME main" > /etc/apt/sources.list.d/adoptium.list
  apt-get update -q && apt-get install -y -q temurin-25-jre >/dev/null
  java -version 2>&1 | head -1

  say "Node.js 24 (NodeSource apt repository)"
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
  apt-get update -q && apt-get install -y -q nodejs >/dev/null
  node --version

  say "signal-cli $SIGNAL_CLI_VERSION (pinned)"
  install -d -m 0755 "$OPT"
  if [ ! -x "$OPT/signal-cli-$SIGNAL_CLI_VERSION/bin/signal-cli" ]; then
    TMP="$(mktemp -d)"
    curl -fsSL -o "$TMP/sc.tar.gz" \
      "https://github.com/AsamK/signal-cli/releases/download/v$SIGNAL_CLI_VERSION/signal-cli-$SIGNAL_CLI_VERSION.tar.gz"
    SUM="$(sha256sum "$TMP/sc.tar.gz" | cut -d' ' -f1)"
    if [ -n "${SIGNAL_CLI_SHA256:-}" ] && [ "$SUM" != "$SIGNAL_CLI_SHA256" ]; then
      echo "signal-cli checksum mismatch: got $SUM, expected $SIGNAL_CLI_SHA256" >&2; exit 1
    fi
    tar -xzf "$TMP/sc.tar.gz" -C "$OPT"
    echo "$SUM  signal-cli-$SIGNAL_CLI_VERSION.tar.gz" > "$OPT/signal-cli-$SIGNAL_CLI_VERSION.sha256"
    rm -rf "$TMP"
    echo "   sha256 $SUM (recorded in $OPT/signal-cli-$SIGNAL_CLI_VERSION.sha256)"
  fi
  ln -sfn "$OPT/signal-cli-$SIGNAL_CLI_VERSION" "$OPT/signal-cli"
  "$OPT/signal-cli/bin/signal-cli" --version

  say "Google Cloud CLI (backups use the VM service account)"
  if ! command -v gcloud >/dev/null; then
    curl -fsSL https://packages.cloud.google.com/apt/doc/apt-key.gpg | gpg --dearmor --yes -o /etc/apt/keyrings/cloud.google.gpg
    echo "deb [signed-by=/etc/apt/keyrings/cloud.google.gpg] https://packages.cloud.google.com/apt cloud-sdk main" > /etc/apt/sources.list.d/google-cloud-sdk.list
    apt-get update -q && apt-get install -y -q google-cloud-cli >/dev/null
  fi

  say "user signalhub and directories"
  id signalhub >/dev/null 2>&1 || useradd --system --home-dir "$DATA" --shell /usr/sbin/nologin --user-group signalhub
  install -d -o root -g root -m 0755 "$ETC"
  install -d -o root -g root -m 0700 "$ETC/secrets"
  install -d -o signalhub -g signalhub -m 0750 "$DATA"
  install -d -o signalhub -g signalhub -m 0700 "$DATA/signal-cli"

  say "GitHub host key (checked against GitHub's published fingerprint)"
  ssh-keyscan -t ed25519 github.com 2>/dev/null > "$ETC/github_known_hosts.new"
  FP="$(ssh-keygen -lf "$ETC/github_known_hosts.new" | awk '{print $2}')"
  if [ "$FP" != "$GITHUB_ED25519_FP" ]; then
    rm -f "$ETC/github_known_hosts.new"
    echo "github.com host key fingerprint $FP does not match $GITHUB_ED25519_FP; stopping" >&2; exit 1
  fi
  mv -f "$ETC/github_known_hosts.new" "$ETC/github_known_hosts"; chmod 0644 "$ETC/github_known_hosts"

  free -m
  echo; echo "base: done. Next: sudo bash provision.sh keys"
}

phase_keys() {
  install -d -o root -g root -m 0700 "$ETC/secrets"
  say "read-only deploy keys (one per repository; GitHub does not allow sharing one)"
  for repo in song-ingest church-announcements worship-duty-app; do
    f="$ETC/secrets/deploy_${repo//-/_}"
    if [ ! -s "$f" ]; then
      rm -f "$f" "$f.pub"
      ssh-keygen -q -t ed25519 -N '' -C "signal-hub VM read-only ($repo)" -f "$f"
      chmod 0600 "$f"
    fi
    echo
    echo "--- add to https://github.com/$OWNER/$repo/settings/keys  (title: signal-hub VM, leave 'Allow write access' OFF)"
    cat "$f.pub"
  done

  say "backup encryption key (age)"
  if [ ! -s "$ETC/backup-age-recipient.txt" ]; then
    KEYFILE=/root/signal-hub-backup-PRIVATE-key.txt
    umask 077
    age-keygen -o "$KEYFILE" 2>/dev/null
    age-keygen -y "$KEYFILE" > "$ETC/backup-age-recipient.txt"
    chmod 0644 "$ETC/backup-age-recipient.txt"
    echo "A private key for decrypting backups was written to $KEYFILE (root only)."
    echo "Copy it into your password manager:   sudo cat $KEYFILE"
    echo "then delete it from the VM:           sudo shred -u $KEYFILE"
    echo "(Without it, backups cannot be read by anyone, including us.)"
  else
    echo "already set up: $ETC/backup-age-recipient.txt"
  fi
  echo; echo "keys: done. After the three deploy keys are added on GitHub: sudo bash provision.sh deploy"
}

clone_or_pull() {
  local repo="$1" key="$ETC/secrets/deploy_${1//-/_}"
  export GIT_SSH_COMMAND="ssh -i $key -o IdentitiesOnly=yes -o UserKnownHostsFile=$ETC/github_known_hosts -o StrictHostKeyChecking=yes"
  if [ ! -d "$OPT/$repo/.git" ]; then
    git clone --quiet --branch "$BRANCH" "git@github.com:$OWNER/$repo.git" "$OPT/$repo"
  else
    git -C "$OPT/$repo" fetch --quiet origin "$BRANCH"
    git -C "$OPT/$repo" checkout --quiet "$BRANCH"
    git -C "$OPT/$repo" reset --quiet --hard "origin/$BRANCH"
  fi
  echo "   $repo at $(git -C "$OPT/$repo" rev-parse --short HEAD) ($BRANCH)"
  unset GIT_SSH_COMMAND
}

phase_deploy() {
  say "code (branch $BRANCH)"
  clone_or_pull song-ingest
  clone_or_pull church-announcements
  chmod -R go-w "$OPT"
  bash "$OPT/song-ingest/deploy/install.sh"
}

case "$PHASE" in
  base) phase_base ;;
  keys) phase_keys ;;
  deploy) phase_deploy ;;
  all) phase_base; phase_keys ;;
  *) echo "usage: sudo bash provision.sh base|keys|deploy" >&2; exit 2 ;;
esac
