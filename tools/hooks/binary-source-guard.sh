#!/usr/bin/env bash
set -euo pipefail

if [ $# -ne 2 ]; then
	echo "usage: $0 <base> <ref>" >&2
	exit 1
fi
base="$1"
ref="$2"

if ! git rev-parse --verify --end-of-options "${base}^{commit}" >/dev/null 2>&1; then
	echo "error: \"$base\" does not resolve to a git ref" >&2
	exit 1
fi
if ! git rev-parse --verify --end-of-options "${ref}^{commit}" >/dev/null 2>&1; then
	echo "error: \"$ref\" does not resolve to a git ref" >&2
	exit 1
fi

SOURCE_EXTS='ts js mjs svelte json jsonc md sh sql css html yml tsv py'

numstat=$(git diff --numstat --diff-filter=AM --end-of-options "$base...$ref" --)
hits=""
while IFS=$'\t' read -r added deleted path; do
	[ "$added" = "-" ] && [ "$deleted" = "-" ] || continue
	ext="${path##*.}"
	for e in $SOURCE_EXTS; do
		if [ "$ext" = "$e" ]; then
			hits="${hits}${path}"$'\n'
			break
		fi
	done
done <<< "$numstat"

if [ -n "$hits" ]; then
	echo "BLOCK: binary-classified source file — review tools cannot see its content:" >&2
	printf '%s' "$hits" | while IFS= read -r p; do
		[ -n "$p" ] && echo "  $p" >&2
	done
	exit 2
fi
exit 0
