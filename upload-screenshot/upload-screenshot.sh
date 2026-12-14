#!/usr/bin/env bash
set -euo pipefail

die() { printf 'error: %s\n' "$1" >&2; exit 1; }

usage() {
	die "usage: $0 <pr-number-or-branch> <image-file> [label]
       $0 --pair <pr-number-or-branch> <before-image> <after-image> [label-prefix]
       PR numbers accept digits or pr-<digits>. Use refs/heads/<branch> for a branch with either spelling."
}

if [ "${1:-}" = "--pair" ]; then
	shift
	[ $# -ge 3 ] || usage
	PTARGET="$1"; PBEFORE="$2"; PAFTER="$3"; PLABEL="${4:-}"
	[ -f "$PBEFORE" ] || die "before image not found: $PBEFORE"
	[ -f "$PAFTER" ] || die "after image not found: $PAFTER"
	if command -v md5 >/dev/null; then
		H1=$(md5 -q "$PBEFORE"); H2=$(md5 -q "$PAFTER")
	else
		H1=$(md5sum "$PBEFORE" | cut -d' ' -f1); H2=$(md5sum "$PAFTER" | cut -d' ' -f1)
	fi
	[ "$H1" != "$H2" ] || die "before/after are BYTE-IDENTICAL ($H1) — fix ineffective or capture harness broken (unloaded-styles class). Investigate and report; do not paper over."
	bash "$0" "$PTARGET" "$PBEFORE" "${PLABEL:+$PLABEL-}before"
	bash "$0" "$PTARGET" "$PAFTER" "${PLABEL:+$PLABEL-}after"
	exit 0
fi

[ $# -ge 2 ] || usage
TARGET="$1"
SRC="$2"
LABEL="${3:-}"

[ -f "$SRC" ] || die "image not found: $SRC"
command -v bun >/dev/null || die "Bun not found"

if [[ "$TARGET" =~ ^(pr-)?([0-9]+)$ ]]; then
	PR="${BASH_REMATCH[2]}"
	KEY_PREFIX="pr-$PR"
	DEFAULT_ALT="PR #$PR screenshot"
else
	BRANCH="${TARGET#refs/heads/}"
	git check-ref-format "refs/heads/$BRANCH" || die "invalid branch name: $BRANCH"
	ENCODED_BRANCH="$(bun -e 'console.log(Buffer.from(process.argv[1]).toString("base64url"))' -- "$BRANCH")"
	KEY_PREFIX="branch-$ENCODED_BRANCH"
	DEFAULT_ALT="Branch screenshot"
fi

config_value() {
	[ -f "$CONFIG" ] || return 0
	(
		. "$CONFIG"
		printf '%s' "${!1:-}"
	)
}

check_credential_pair() {
	if [[ -n "${R2_ACCESS_KEY_ID:-}" || -n "${R2_SECRET_ACCESS_KEY:-}" ]]; then
		: "${R2_ACCESS_KEY_ID:?set both R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY together}"
		: "${R2_SECRET_ACCESS_KEY:?set both R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY together}"
	fi
}

check_credential_pair
if [[ -z "${R2_ACCOUNT_ID:-}" || -z "${R2_BUCKET:-}" || -z "${R2_PUBLIC_HOST:-}" || -z "${R2_ACCESS_KEY_ID:-}" ]]; then
	REMOTE="$(git remote get-url origin 2>/dev/null || true)"
	REPO=""
	if [[ "$REMOTE" =~ (^|[@/])github\.com[:/][^/]+/([[:alnum:]_.-]+)/?$ ]]; then
		REPO="${BASH_REMATCH[2]%.git}"
		[[ "$REPO" != "." && "$REPO" != ".." ]] || REPO=""
	fi
	[[ -n "$REPO" ]] || die "set all five R2 variables in the environment or run from a checkout with a GitHub origin"
	CONFIG="$HOME/.config/$REPO/r2-screenshots.env"

	R2_ACCOUNT_ID="${R2_ACCOUNT_ID:-$(config_value R2_ACCOUNT_ID)}"
	R2_BUCKET="${R2_BUCKET:-$(config_value R2_BUCKET)}"
	R2_PUBLIC_HOST="${R2_PUBLIC_HOST:-$(config_value R2_PUBLIC_HOST)}"
	R2_ACCESS_KEY_ID="${R2_ACCESS_KEY_ID:-$(config_value R2_ACCESS_KEY_ID)}"
	R2_SECRET_ACCESS_KEY="${R2_SECRET_ACCESS_KEY:-$(config_value R2_SECRET_ACCESS_KEY)}"
	: "${R2_ACCOUNT_ID:?set R2_ACCOUNT_ID in the environment or $CONFIG}"
	: "${R2_BUCKET:?set R2_BUCKET in the environment or $CONFIG}"
	: "${R2_PUBLIC_HOST:?set R2_PUBLIC_HOST in the environment or $CONFIG}"
	: "${R2_ACCESS_KEY_ID:?set R2_ACCESS_KEY_ID in the environment or $CONFIG}"
	: "${R2_SECRET_ACCESS_KEY:?set R2_SECRET_ACCESS_KEY in the environment or $CONFIG}"
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

if command -v cwebp >/dev/null; then
	EXT="webp"; CT="image/webp"; OUT="$TMP/shot.webp"
	cwebp -quiet -m 6 -q 92 "$SRC" -o "$OUT" || die "cwebp conversion failed"
elif command -v magick >/dev/null; then
	EXT="jpg"; CT="image/jpeg"; OUT="$TMP/shot.jpg"
	magick "$SRC" -quality 92 "$OUT" || die "imagemagick (magick) conversion failed"
elif command -v convert >/dev/null; then
	EXT="jpg"; CT="image/jpeg"; OUT="$TMP/shot.jpg"
	convert "$SRC" -quality 92 "$OUT" || die "imagemagick (convert) conversion failed"
elif command -v sips >/dev/null; then
	EXT="jpg"; CT="image/jpeg"; OUT="$TMP/shot.jpg"
	sips -s format jpeg -s formatOptions 92 "$SRC" --out "$OUT" >/dev/null || die "sips conversion failed"
else
	die "no image converter found — install cwebp (recommended) or imagemagick"
fi

UUID="$(bun -e 'console.log(crypto.randomUUID())')"
SLUG=""
[ -n "$LABEL" ] && SLUG="-$(printf '%s' "$LABEL" | tr 'A-Z ' 'a-z-' | tr -cd 'a-z0-9-')"
KEY="${KEY_PREFIX}/${UUID}${SLUG}.${EXT}"

AWS_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID" \
AWS_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY" \
	bun -e '
		import { S3Client } from "bun";
		const [endpoint, bucket, key, file, type] = process.argv.slice(1);
		try {
			const client = new S3Client({
				accessKeyId: process.env.AWS_ACCESS_KEY_ID,
				secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
				endpoint, bucket, region: "auto",
			});
			await client.write(key, await Bun.file(file).arrayBuffer(), { type });
		} catch (error) {
			const code = typeof error?.code === "string" ? error.code : "UnknownError";
			const secrets = [process.env.AWS_ACCESS_KEY_ID, process.env.AWS_SECRET_ACCESS_KEY];
			const safe = /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(code) && !secrets.some(value => value && code.includes(value));
			console.error("R2 upload failed:", safe ? code : "UnknownError");
			process.exit(1);
		}
	' "https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com" "$R2_BUCKET" "$KEY" "$OUT" "$CT" \
		|| die "R2 screenshot upload failed"

URL="https://${R2_PUBLIC_HOST}/${KEY}"
ALT="${LABEL:-$DEFAULT_ALT}"
SIZE="$(du -h "$OUT" | cut -f1)"

printf '\n✅ uploaded (%s, %s)\n' "$EXT" "$SIZE"
printf '   key: %s\n' "$KEY"
printf '   url: %s\n\n' "$URL"
printf 'markdown:\n![%s](%s)\n' "$ALT" "$URL"
