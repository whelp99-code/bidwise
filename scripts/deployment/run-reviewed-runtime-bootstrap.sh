#!/bin/bash
# User-operated launcher. No sudo policy change or reusable root access.
set -euo pipefail
[[ $# == 0 ]] || { printf 'Usage: bash run-reviewed-runtime-bootstrap.sh\n' >&2; exit 2; }
[[ $(/usr/bin/hostname) == qa-host-example && $(/usr/bin/id -un) == exampleuser ]] || { printf 'Run in the authenticated qa-example terminal.\n' >&2; exit 1; }
exec /usr/bin/sudo /bin/bash --noprofile --norc -c '
  set -euo pipefail
  umask 077
  export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
  directory=$(/usr/bin/mktemp -d /root/bidwise-identity.XXXXXXXX)
  /usr/bin/install -o root -g root -m 0700 -- "$1" "$directory/bootstrap.sh"
  printf "%s  %s\n" "$2" "$directory/bootstrap.sh" | /usr/bin/sha256sum --check --strict -
  exec /bin/bash --noprofile --norc "$directory/bootstrap.sh" --apply
' bidwise-identity-bootstrap \
  /home/exampleuser/example/projects/bidwise-internal/.identity-bootstrap.XXXXXXXX/bootstrap-runtime-identity.sh \
  7dfefae8691a161d48999edc60e43de04426dff323e845b9c29844456683fa67
