#!/bin/sh
# Shared gitleaks runner for lefthook (ADR-0009).
#   gitleaks.sh staged          scan staged changes (pre-commit)
#   gitleaks.sh message <file>  scan the commit message (commit-msg)
# Uses .gitleaks.private.toml (default rules + private values) when present. Findings are redacted
# (--verbose shows rule, file and line locally; CI prints only rule/file/line, see ci.yml).
set -eu

mode="${1:-}"
root="$(git rev-parse --show-toplevel)"
private="$root/.gitleaks.private.toml"
env_file="$root/.env"

if ! command -v gitleaks >/dev/null 2>&1; then
  echo "gitleaks is not installed (brew install gitleaks). Commit blocked." >&2
  exit 1
fi

if [ -f "$env_file" ]; then
  if [ ! -f "$private" ] || [ "$env_file" -nt "$private" ]; then
    echo "Private gitleaks rules are missing or older than .env. Run: pnpm secrets:gitleaks" >&2
    exit 1
  fi
fi

run() {
  if [ -f "$private" ]; then
    gitleaks "$@" --config "$private"
  else
    gitleaks "$@"
  fi
}

case "$mode" in
  staged)
    run git --pre-commit --staged --redact --verbose --no-banner --log-level warn "$root"
    ;;
  message)
    msg_file="${2:?commit message file required}"
    run stdin --redact --verbose --no-banner --log-level warn <"$msg_file"
    ;;
  *)
    echo "usage: gitleaks.sh staged | message <file>" >&2
    exit 2
    ;;
esac
