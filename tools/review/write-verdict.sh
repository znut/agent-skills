#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(dirname "$(realpath "${BASH_SOURCE[0]}")")"
source "$SCRIPT_DIR/lib/focuses.sh"
source "$SCRIPT_DIR/lib/publish-verdict.sh"

[ $# -eq 4 ] || { echo "usage: $0 <reviewed-sha> <base-sha> <focus> <content-file>" >&2; exit 1; }
sha="$1"
base="$2"
focus="$3"
content_file="$4"

[[ "$sha" =~ ^[0-9a-f]{7,40}$ ]] || { echo "error: \"$sha\" is not a lowercase hex sha (7-40 chars)" >&2; exit 1; }
sha="$(git rev-parse --verify --end-of-options "${sha}^{commit}")" || exit 1
base="$(git rev-parse --verify --end-of-options "${base}^{commit}")" || exit 1
valid_review_focus "$focus" || { echo "error: invalid review focus: $focus" >&2; exit 1; }
[ -f "$content_file" ] || { echo "error: content file \"$content_file\" not found" >&2; exit 1; }

case "$(head -n1 "$content_file")" in
	PASS | BLOCK) ;;
	*) echo 'error: the first line of the verdict must be PASS or BLOCK' >&2; exit 1 ;;
esac
validate_consumer_section "$content_file" || exit 1

verdict_dir="$(git rev-parse --path-format=absolute --git-common-dir)/.review-verdicts"
mkdir -p "$verdict_dir"
dest="$verdict_dir/${sha}-${base}-${focus}.md"
[[ ! "$content_file" -ef "$dest" ]] || { echo 'error: content file is already the published verdict' >&2; exit 1; }
if [[ -f "$dest" && "$(head -n1 "$dest")" == BLOCK && "$(head -n1 "$content_file")" == PASS ]]; then
	echo "error: this commit already has a BLOCK, which a second review cannot turn into a PASS. Commit a fix and review the new commit; if the BLOCK is wrong, report it: $dest" >&2
	exit 1
fi
staged="$(mktemp "$verdict_dir/.verdict.XXXXXX")"
trap 'rm -f "$staged"' EXIT
cat -- "$content_file" > "$staged"
mv -- "$staged" "$dest"
rm -- "$content_file"
echo "wrote $dest"
