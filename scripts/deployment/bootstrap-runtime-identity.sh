#!/bin/bash
# Fixed-host, one-time identity preparation. Not an application deployment.
set -Eeuo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
unset CDPATH ENV BASH_ENV

readonly account=bidwise_runtime
readonly home=/var/lib/bidwise-runtime
# Retry v2 preserves the first attempt's root-private receipt unchanged.
# All unused-identity/path/basic-ACL guards still apply; partial identities
# cannot be resumed just by changing this receipt name.
readonly receipt=/var/lib/bidwise-runtime-bootstrap-v2
readonly socket=/home/exampleuser/example/projects/bidwise-internal/socket
readonly -a traversal=(/home/exampleuser /home/exampleuser/example /home/exampleuser/example/projects /home/exampleuser/example/projects/bidwise-internal "$socket")
mode=${1:---check}
[[ $# -le 1 && ( $mode == --check || $mode == --apply ) ]] || { printf 'Usage: %s [--check|--apply]\n' "$0" >&2; exit 2; }
fail() { printf 'BOOTSTRAP_REFUSED: %s\n' "$1" >&2; exit 1; }
absent() { [[ ! -e $1 && ! -L $1 ]] || fail "path already exists: $1; inspect previous/partial work, do not overwrite"; }
assert_dir() {
  [[ -d $1 && ! -L $1 && $(/usr/bin/realpath -e -- "$1") == "$1" ]] || fail "non-canonical directory: $1"
  [[ $(/usr/bin/stat -c '%u:%g:%a' -- "$1") == "$2" ]] || fail "unexpected owner/mode: $1"
}
assert_no_entry() {
  local status=0
  /usr/bin/getent "$1" "$account" >/dev/null || status=$?
  [[ $status == 2 ]] || fail "$1 account exists or directory service unavailable"
}
assert_denied() {
  local status=0
  # Kernel access checks honor named ACLs. Only permission errors mean denied;
  # missing paths and runner/program errors must not produce success.
  /usr/sbin/runuser -u "$account" -- /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/node -e '
    const fs=require("node:fs");
    const mode={"-r":fs.constants.R_OK,"-x":fs.constants.X_OK}[process.argv[1]];
    if(mode===undefined)process.exit(96);
    try{fs.accessSync(process.argv[2],mode);process.exit(0);}
    catch(e){process.exit(["EACCES","EPERM"].includes(e.code)?42:96);}
  ' -- "$1" "$2" || status=$?
  [[ $status == 42 ]] || fail "denial check failed or access unexpectedly allowed: $2"
}

[[ $(/usr/bin/uname -s) == Linux && $(/usr/bin/hostname) == qa-host-example ]] || fail 'wrong host'
if [[ $mode == --apply ]]; then
  [[ $EUID == 0 && ${SUDO_USER:-} == exampleuser && ${SUDO_UID:-} == 1000 ]] || fail 'run through the approved exampleuser sudo terminal'
fi
[[ $(/usr/bin/id -u exampleuser) == 1000 && $(/usr/bin/id -g exampleuser) == 1000 ]] || fail 'exampleuser identity changed'
for binary in /usr/sbin/useradd /usr/sbin/runuser /usr/sbin/nologin /usr/bin/getfacl /usr/bin/setfacl /usr/bin/loginctl /usr/bin/systemctl /usr/bin/install /usr/bin/passwd /usr/bin/node; do
  [[ -x $binary ]] || fail "missing prerequisite: $binary"
done
defaults=$(/usr/sbin/useradd -D)
[[ $'\n'$defaults$'\n' == *$'\nCREATE_MAIL_SPOOL=no\n'* ]] || fail 'mail spool default changed; review before account creation'
assert_dir / 0:0:755
assert_dir /var 0:0:755
assert_dir /var/lib 0:0:755
assert_dir /home 0:0:755
assert_dir /home/exampleuser 1000:1000:750
assert_dir /home/exampleuser/example 1000:1000:775
assert_dir /home/exampleuser/example/projects 1000:1000:775
assert_dir /home/exampleuser/example/projects/bidwise-internal 1000:1000:700
assert_dir "$socket" 1000:1000:700
assert_dir /home/exampleuser/example/projects/bidwise-internal/app 1000:1000:700
assert_dir /home/exampleuser/example/projects/bidwise-internal/pgdata 1000:1000:700
key=/home/exampleuser/example/projects/bidwise-internal/app/.env.local
[[ -f $key && ! -L $key && $(/usr/bin/realpath -e -- "$key") == "$key" ]] || fail 'expected private key file missing or non-canonical; contents not inspected'
[[ -S $socket/.s.PGSQL.55439 && ! -L $socket/.s.PGSQL.55439 ]] || fail 'expected database socket missing'
assert_no_entry passwd
assert_no_entry group
absent "$home"
absent "$receipt"
absent /var/lib/systemd/linger/bidwise_runtime
# Preserve the observed basic ACL contract. Unexpected named/default entries
# require review rather than silently recalculating their permission mask.
for dir in "${traversal[@]}"; do
  acl=$(/usr/bin/getfacl -cp -- "$dir")
  [[ $acl != *default:* && $acl != *mask::* && $(printf '%s\n' "$acl" | /usr/bin/wc -l) -eq 3 ]] || fail "unexpected ACL: $dir"
done
printf 'PREFLIGHT_PASS: fixed host, paths, socket and unused account; no changes yet\n'
if [[ $mode == --check ]]; then
  printf 'CHECK_ONLY: sudo execution, identity creation and user-bus startup remain untested\n'
  exit 0
fi

# Atomic new receipt directory is also the one-shot interlock. On any failure,
# keep evidence and partial work; do not delete accounts or restore stale ACLs.
/usr/bin/mkdir -m 0700 -- "$receipt"
trap 'status=$?; if [[ $status != 0 ]]; then printf "status=PARTIAL\nexit=%s\nlast_completed_stage_in=progress\n" "$status" > "$receipt/failure"; printf "BOOTSTRAP_PARTIAL: exit=%s; inspect %s; no automatic rollback\n" "$status" "$receipt" >&2; fi' EXIT
/usr/bin/getfacl -p -- "${traversal[@]}" > "$receipt/acl.before"
printf 'stage=preflight\n' > "$receipt/progress"
/usr/sbin/useradd --system --user-group --no-create-home --home-dir "$home" --shell /usr/sbin/nologin "$account"
uid=$(/usr/bin/id -u "$account")
gid=$(/usr/bin/id -g "$account")
[[ $uid =~ ^[0-9]+$ && $gid =~ ^[0-9]+$ && $uid -gt 0 && $uid -ne 1000 && $gid -ne 1000 ]] || fail 'unexpected allocated identity; inspect receipt'
[[ $(/usr/bin/id -G "$account") == "$gid" ]] || fail 'unexpected supplementary membership; inspect receipt'
[[ $(/usr/bin/passwd -S "$account" | /usr/bin/awk '{print $2}') == L ]] || fail 'account password is not locked; inspect receipt'
printf 'stage=account\nuid=%s\ngid=%s\n' "$uid" "$gid" > "$receipt/progress"
/usr/bin/install -d -o "$uid" -g "$gid" -m 0700 -- "$home" "$home/app"
for dir in "${traversal[@]}"; do
  [[ $(/usr/bin/realpath -e -- "$dir") == "$dir" && ! -L $dir ]] || fail 'directory changed during bootstrap; inspect receipt'
  /usr/bin/setfacl -m "u:$uid:--x" -- "$dir"
done
/usr/bin/getfacl -p -- "${traversal[@]}" > "$receipt/acl.after"
printf 'stage=acl\nuid=%s\ngid=%s\n' "$uid" "$gid" > "$receipt/progress"
# Only the newly allocated UID's manager is started. Existing app/worker/DB
# units, exampleuser login policy, sshd and sudoers are deliberately untouched.
/usr/bin/loginctl enable-linger "$account"
/usr/bin/systemctl start "user@$uid.service"
/usr/bin/systemctl is-active --quiet "user@$uid.service"
[[ -S /run/user/$uid/bus ]] || fail 'new user bus unavailable; inspect receipt'
[[ $(/usr/bin/stat -c '%u' "/run/user/$uid/bus") == "$uid" ]] || fail 'new user bus owner mismatch; inspect receipt'
/usr/sbin/runuser -u "$account" -- /usr/bin/env -i PATH=/usr/bin:/bin HOME="$home" XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" /usr/bin/systemctl --user show-environment >/dev/null
assert_dir "$home" "$uid:$gid:700"
assert_dir "$home/app" "$uid:$gid:700"
/usr/sbin/runuser -u "$account" -- /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/node -e 'process.chdir(process.argv[1])' "$socket"
[[ -f $key && -d /home/exampleuser/example/projects/bidwise-internal/pgdata ]] || fail 'denial-check target disappeared'
assert_denied -r "$socket"
assert_denied -r "$key"
assert_denied -x /home/exampleuser/example/projects/bidwise-internal/pgdata
printf 'status=IDENTITY_PREPARED\nuid=%s\ngid=%s\napplication_deployed=false\ndb_role_created=false\nsecret_copied=false\n' "$uid" "$gid" > "$receipt/result"
printf 'stage=complete\nuid=%s\ngid=%s\n' "$uid" "$gid" > "$receipt/progress"
trap - EXIT
printf 'IDENTITY_PREPARED uid=%s gid=%s; DB grants, source/runtime installation and canary still pending\n' "$uid" "$gid"
