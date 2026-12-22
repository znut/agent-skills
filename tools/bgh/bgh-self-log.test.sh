#!/usr/bin/env bash
# bgh-self-log.test.sh — smoke tests for bgh: BGH_SELF_LOG auto-derivation
# and the ready check. Self-contained bash; uses a stub gh on PATH (never the
# real gh) and a temporary global git config.
set -euo pipefail

script_dir=$(cd "$(dirname "$0")" && pwd)
failures=0

# Clean up markers and temp dirs on exit.
tmp=$(mktemp -d)
trap 'rm -rf "$tmp" "/tmp/pi-session-roles/test-pi-session" "/tmp/pi-session-roles/a" "/tmp/cc-session-roles/test-cc-session" "/tmp/codex-session-roles/test-codex-session"' EXIT

# --- stub gh -----------------------------------------------------------------
mkdir -p "$tmp/bin"
cat > "$tmp/bin/gh" <<'EOF'
#!/bin/sh
[ -n "${STUB_TOKEN_SEEN:-}" ] && printf '%s' "${GH_TOKEN:-}" > "$STUB_TOKEN_SEEN"
printf '%s\n' 'https://github.com/x/y/pull/1#issuecomment-777001'
EOF
chmod +x "$tmp/bin/gh"
# Stub security: never the real keychain. Item bgh-test-item holds a fake
# value; any other item is missing (security exits 44).
cat > "$tmp/bin/security" <<'EOF'
#!/bin/sh
[ "$1 $2 $3 $4" = "find-generic-password -s bgh-test-item -w" ] && { echo fake-item-token; exit 0; }
exit 44
EOF
chmod +x "$tmp/bin/security"
export PATH="$tmp/bin:$PATH"

# Ensure the stub wins; if a real gh exists elsewhere, it must not be first.
if [ "$(command -v gh)" != "$tmp/bin/gh" ]; then
	echo "FAIL: gh is not the stub" >&2
	exit 1
fi

# --- git config isolated to temp file -----------------------------------------
export GIT_CONFIG_GLOBAL="$tmp/.gitconfig"
export AGENT_TOOLS_HOME="$tmp" AGENT_STATE_DIR=""
unset GH_TOKEN CLAUDE_CODE_SESSION_ID PI_SESSION_ID CODEX_THREAD_ID BGH_SELF_LOG
git init -q "$tmp/repo"
cd "$tmp/repo"
sev_dir="$(cd "$tmp" && pwd -P | sed 's|^/||; s|/|-|g')"
sev_dir="$tmp/var/repos/$sev_dir-repo/self-events"

# Use the bot-token path with a dummy token file; personal mode exits before
# auto-derivation, so the bot path is needed to exercise self-log derivation.
token_file="$tmp/token"
printf '%s\n' 'fake-token' > "$token_file"
export BGH_TOKEN_FILE="$token_file"

# --- helper -------------------------------------------------------------------
run_bgh() {
	"$script_dir/bgh" "$@"
}

reset_sev() {
	rm -rf "$sev_dir"
	mkdir -p "$sev_dir"
}

assert_id_logged() {
	local file=$1
	if [ -f "$file" ] && grep -qE '^777001$|"id":777001[,}]' "$file"; then
		echo "PASS: id logged in $file"
	else
		echo "FAIL: expected 777001 in $file"; ((failures++)) || true
	fi
}

assert_id_not_logged() {
	local file=$1
	if [ -f "$file" ] && grep -qE '^777001$|"id":777001[,}]' "$file"; then
		echo "FAIL: unexpected id in $file"; ((failures++)) || true
	else
		echo "PASS: id not logged in $file"
	fi
}

# (a) pi posting-shaped call with marker -------------------------------
echo "--- case (a): pi posting-shaped with marker ---"
reset_sev
mkdir -p /tmp/pi-session-roles
printf '%s\n' "pm-cc-platform" > "/tmp/pi-session-roles/test-pi-session"
(
	unset CLAUDE_CODE_SESSION_ID || true
	export PI_SESSION_ID="test-pi-session"
	run_bgh pr comment 1 --body "hello"
)
assert_id_logged "$sev_dir/pm-cc-platform.writes"

# (b) pi read-shaped call ------------------------------------------------------
echo "--- case (b): pi read-shaped ---"
reset_sev
(
	unset CLAUDE_CODE_SESSION_ID || true
	export PI_SESSION_ID="test-pi-session"
	run_bgh api "repos/x/y/issues"
)
assert_id_not_logged "$sev_dir/pm-cc-platform.writes"

# (c) pi posting-shaped with NO marker ---------------------------------------
echo "--- case (c): pi posting-shaped without marker ---"
reset_sev
rm -f "/tmp/pi-session-roles/test-pi-session"
(
	unset CLAUDE_CODE_SESSION_ID || true
	export PI_SESSION_ID="test-pi-session"
	run_bgh pr comment 1 --body "hello"
)
assert_id_not_logged "$sev_dir/pm-cc-platform.writes"

# (d) explicit BGH_SELF_LOG overrides derivation -----------------------------
echo "--- case (d): explicit BGH_SELF_LOG overrides ---"
reset_sev
explicit_log="$tmp/explicit.ids"
mkdir -p "$sev_dir"
printf '%s\n' "pm-cc-platform" > "/tmp/pi-session-roles/test-pi-session"
(
	unset CLAUDE_CODE_SESSION_ID || true
	export PI_SESSION_ID="test-pi-session"
	export BGH_SELF_LOG="$explicit_log"
	run_bgh pr comment 1 --body "hello"
)
assert_id_logged "$explicit_log"
assert_id_not_logged "$sev_dir/pm-cc-platform.ids"

# (e) path-unsafe PI_SESSION_ID ----------------------------------------------
echo "--- case (e): path-unsafe PI_SESSION_ID ---"
reset_sev
# create a sibling that would match a naive prefix if not guarded
mkdir -p "/tmp/pi-session-roles/a"
printf '%s\n' "pm-cc-platform" > "/tmp/pi-session-roles/a/b"
(
	unset CLAUDE_CODE_SESSION_ID || true
	export PI_SESSION_ID="a/b"
	run_bgh pr comment 1 --body "hello"
)
assert_id_not_logged "$sev_dir/pm-cc-platform.writes"

# (f) Claude Code branch regression ------------------------------------------
echo "--- case (f): Claude Code branch regression ---"
reset_sev
mkdir -p /tmp/cc-session-roles
printf '%s\n' "pm-cc-platform" > "/tmp/cc-session-roles/test-cc-session"
(
	unset PI_SESSION_ID || true
	export CLAUDE_CODE_SESSION_ID="test-cc-session"
	run_bgh pr comment 1 --body "hello"
)
assert_id_logged "$sev_dir/pm-cc-platform.writes"

# (f2) Codex branch -----------------------------------------------------------
echo "--- case (f2): Codex branch ---"
reset_sev
mkdir -p /tmp/codex-session-roles
printf '%s' "pm-cc-platform" > "/tmp/codex-session-roles/test-codex-session"
(
	unset CLAUDE_CODE_SESSION_ID PI_SESSION_ID || true
	export CODEX_THREAD_ID="test-codex-session"
	run_bgh pr comment 1 --body "hello"
)
assert_id_logged "$sev_dir/pm-cc-platform.writes"

# (g) ready check declared and failing: refuse, gh not called ----------------
echo "--- case (g): ready check fails ---"
cat > "$tmp/check-fail" <<'EOF'
#!/bin/sh
echo "gate red for pr $1"; exit 1
EOF
cat > "$tmp/check-pass" <<'EOF'
#!/bin/sh
[ "$1" = "5" ] && exit 0; exit 1
EOF
chmod +x "$tmp/check-fail" "$tmp/check-pass"
# The stub gh prints an issuecomment URL; the check scripts never do, so that
# token tells a real gh call apart from the check's own output.
gh_called() { case $1 in *issuecomment*) return 0 ;; *) return 1 ;; esac; }
git config --global agent.ready-check "$tmp/check-fail"
if out=$(run_bgh pr ready 5 2>/dev/null); then
	echo "FAIL: ready allowed despite a failing check"; ((failures++)) || true
elif gh_called "$out"; then
	echo "FAIL: gh was called after a failed check"; ((failures++)) || true
else
	echo "PASS: ready refused, gh not called"
fi

# (h) ready check passes: gh called ------------------------------------------
echo "--- case (h): ready check passes ---"
git config --global agent.ready-check "$tmp/check-pass"
if out=$(run_bgh pr ready 5 2>/dev/null) && gh_called "$out"; then
	echo "PASS: ready allowed after a passing check"
else
	echo "FAIL: ready blocked despite a passing check"; ((failures++)) || true
fi

# (i) --undo is never gated ---------------------------------------------------
echo "--- case (i): --undo bypasses the check ---"
git config --global agent.ready-check "$tmp/check-fail"
if out=$(run_bgh pr ready 5 --undo 2>/dev/null) && gh_called "$out"; then
	echo "PASS: undo not gated"
else
	echo "FAIL: undo was gated"; ((failures++)) || true
fi

# (k) installed as gh ahead of the real binary: no recursion, the real gh is
# the first PATH entry that is not the shim itself.
echo "--- case (k): invoked as gh through a symlink ---"
mkdir -p "$tmp/shim"
ln -s "$script_dir/bgh" "$tmp/shim/gh"
if out=$(PATH="$tmp/shim:$PATH" gh pr comment 1 --body "hello" 2>&1) && gh_called "$out"; then
	echo "PASS: gh shim reached the real gh"
else
	echo "FAIL: gh shim: $out"; ((failures++)) || true
fi

# (l) a preset GH_TOKEN passes through with no identity lookup ------------
echo "--- case (l): preset GH_TOKEN passes through ---"
if out=$(env -u BGH_TOKEN_FILE GH_TOKEN=preset "$script_dir/bgh" pr view 1 2>&1) && gh_called "$out"; then
	echo "PASS: preset GH_TOKEN passed through"
else
	echo "FAIL: preset GH_TOKEN: $out"; ((failures++)) || true
fi

# (m) outside a git repo the real gh runs unchanged --------------------------
echo "--- case (m): outside a git repo ---"
mkdir -p "$tmp/nogit"
if out=$(cd "$tmp/nogit" && env -u BGH_TOKEN_FILE "$script_dir/bgh" pr view 1 2>&1) && gh_called "$out"; then
	echo "PASS: real gh ran outside a repo"
else
	echo "FAIL: outside a repo: $out"; ((failures++)) || true
fi

# (n)-(p) token source: a fresh repo with local config, no BGH_TOKEN_FILE.
krepo="$tmp/krepo"
git init -q "$krepo"
seen="$tmp/token-seen"
run_k() { (cd "$krepo" && env -u BGH_TOKEN_FILE STUB_TOKEN_SEEN="$seen" "$script_dir/bgh" pr view 1); }

echo "--- case (n): keychain item wins over the token file ---"
git -C "$krepo" config agent.bot-token-item bgh-test-item
git -C "$krepo" config agent.bot-token-file "$token_file"
rm -f "$seen"
if run_k >/dev/null 2>&1 && [ "$(cat "$seen")" = "fake-item-token" ]; then
	echo "PASS: keychain item token sent"
else
	echo "FAIL: item did not win"; ((failures++)) || true
fi

echo "--- case (o): missing keychain item exits 1 with the store command ---"
git -C "$krepo" config agent.bot-token-item bgh-missing-item
rm -f "$seen"
rc=0
err=$(run_k 2>&1 >/dev/null) || rc=$?
if [ "$rc" -eq 1 ] && [ ! -e "$seen" ] \
	&& printf '%s' "$err" | grep -qF 'bgh: keychain item not found: bgh-missing-item' \
	&& printf '%s' "$err" | grep -qF 'security add-generic-password -U -s bgh-missing-item -a "$USER" -w'; then
	echo "PASS: missing item refused, gh not called"
else
	echo "FAIL: missing item: rc=$rc $err"; ((failures++)) || true
fi

echo "--- case (p): token file still works without an item ---"
git -C "$krepo" config --unset agent.bot-token-item
rm -f "$seen"
if run_k >/dev/null 2>&1 && [ "$(cat "$seen")" = "fake-token" ]; then
	echo "PASS: token file token sent"
else
	echo "FAIL: token file path"; ((failures++)) || true
fi

if [ "$failures" -eq 0 ]; then
	echo "ALL PASS"
	exit 0
else
	echo "FAILURES: $failures"
	exit 1
fi
