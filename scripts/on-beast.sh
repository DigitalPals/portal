#!/usr/bin/env bash
# Runs a command on The Beast, on this working tree as it is (new and uncommitted files too), in a throwaway lease that
# is cleaned up when it ends. For what a container needs the internet for: The Dragon's firewall lets containers reach
# nothing outside, so an image that installs packages can't be built there.
#
#   scripts/on-beast.sh "<task, in a few words>" <command>...
#
# Its exit code is the command's. 75 says The Beast or the way to it is at fault, not the change: fast-test then reports
# that it couldn't run instead of a failed test. Without beast-resource (a CI runner) the command runs right here.
set -euo pipefail
[ $# -ge 2 ] || { echo 'usage: scripts/on-beast.sh "<task>" <command>...' >&2; exit 2; }
task=$1; shift
cd "$(dirname "${BASH_SOURCE[0]}")/.."
command -v beast-resource >/dev/null || exec "$@"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# A tracked file deleted here is left out; tar would stop on it.
git ls-files -z --cached --others --exclude-standard | while IFS= read -r -d '' f; do
  if [ -e "$f" ] || [ -L "$f" ]; then printf '%s\0' "$f"; fi
done | tar --null --files-from=- -cf "$work/tree.tar"

# The lease says when the command starts: a failure before that is the connection's or the lease's.
code=0
beast-resource run --task "$task" --ttl 1h --disposable-data -- bash -c "
  set -eu
  mkdir \"\$AGENT_RESOURCE_WORKSPACE/repo\"
  cd \"\$AGENT_RESOURCE_WORKSPACE/repo\"
  tar -xf -
  echo 'on-beast: started'
  exec $(printf '%q ' "$@")" < "$work/tree.tar" 2>&1 | tee "$work/log" || code=${PIPESTATUS[0]}
if ! grep -q '^on-beast: started$' "$work/log"; then
  echo "on-beast: The Beast didn't start it (exit $code)." >&2
  exit 75
fi
exit "$code"
