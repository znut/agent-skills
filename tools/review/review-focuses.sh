#!/usr/bin/env bash
set -euo pipefail
script_dir=$(dirname "$(realpath "${BASH_SOURCE[0]}")")
source "$script_dir/lib/focuses.sh"

[[ $# -eq 2 ]] || { echo "usage: $0 <base-sha> <reviewed-sha>" >&2; exit 1; }
base=$(git rev-parse --verify --end-of-options "$1^{commit}")
head=$(git rev-parse --verify --end-of-options "$2^{commit}")
cd "$(git rev-parse --show-toplevel)"
review_focuses "$base" "$head"
