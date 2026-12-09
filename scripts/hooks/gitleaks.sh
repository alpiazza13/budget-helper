#!/bin/sh
# Shared gitleaks runner for lefthook (ADR-0009).
#   gitleaks.sh staged          scan staged changes (pre-commit)
#   gitleaks.sh message <file>  scan the commit message (commit-msg)
#
# Uses .gitleaks.private.toml (default rules + private values). Output is ONLY rule id, file and
# line (finding.tmpl): gitleaks' own verbose output prints the surrounding line, which can contain
# other private values, and commits here are often made by agents whose output is logged.
#
# Fails closed: if any local env file (.env, .env.* except .env.example; in a worktree, the main
# folder's too) exists, the private rules must exist and be newer than every one of them. With no
# env file at all there are no local private values to check against, so it warns and scans with
# the default rules only.
set -eu

mode="${1:-}"
root="$(git rev-parse --show-toplevel)"
private="$root/.gitleaks.private.toml"
template="$root/scripts/hooks/finding.tmpl"

if ! command -v gitleaks >/dev/null 2>&1; then
  echo "gitleaks is not installed (brew install gitleaks). Commit blocked." >&2
  exit 1
fi

# In a worktree (ADR-0033) the main folder's env files count too: `pnpm secrets:gitleaks` covers them there.
main="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")"

env_files=0
check_env_files() {
  for f in "$1"/.env "$1"/.env.*; do
    [ -f "$f" ] || continue
    [ "$(basename "$f")" = ".env.example" ] && continue
    env_files=$((env_files + 1))
    if [ ! -f "$private" ] || [ "$f" -nt "$private" ]; then
      echo "Private gitleaks rules are missing or older than $f. Run: pnpm secrets:gitleaks" >&2
      exit 1
    fi
  done
}
check_env_files "$root"
[ "$main" = "$root" ] || check_env_files "$main"

config_args=""
if [ -f "$private" ]; then
  config_args="--config $private"
elif [ "$env_files" -eq 0 ]; then
  echo "warning: no .env and no private gitleaks rules; scanning with the default rules only." >&2
fi

report="$(mktemp "${TMPDIR:-/tmp}/bh-gitleaks.XXXXXX")"
trap 'rm -f "$report"' EXIT

status=0
case "$mode" in
  staged)
    # shellcheck disable=SC2086
    gitleaks git --pre-commit --staged --redact --no-banner --log-level error $config_args \
      --report-format template --report-template "$template" --report-path "$report" "$root" || status=$?
    ;;
  message)
    msg_file="${2:?commit message file required}"
    # shellcheck disable=SC2086
    gitleaks stdin --redact --no-banner --log-level error $config_args \
      --report-format template --report-template "$template" --report-path "$report" <"$msg_file" || status=$?
    ;;
  *)
    echo "usage: gitleaks.sh staged | message <file>" >&2
    exit 2
    ;;
esac

if [ "$status" -ne 0 ]; then
  if [ "$mode" = message ]; then where="the commit message"; else where="staged changes"; fi
  echo "gitleaks: private value or secret found in $where (values not shown):" >&2
  cat "$report" >&2
  echo "" >&2
  echo "Remove it (say \"partner\", use placeholders). Don't bypass with --no-verify." >&2
fi
exit "$status"
