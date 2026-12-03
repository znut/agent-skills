#!/usr/bin/env bash
set -euo pipefail

command_text=$(jq -er '.tool_input.command | strings')
git_push='(^|[^[:alnum:]_.-])git[^[:alnum:]_.-](.*[^[:alnum:]_.-])?push([^[:alnum:]_.-]|$)'
force_option='(^|[^[:alnum:]_./-])(--force|-[[:alpha:]]*f[[:alpha:]]*)([^[:alnum:]_.-]|$)'
force_refspec='(^|[^[:alnum:]_./-])\+[^[:space:]]'

if [[ "$command_text" =~ $git_push ]] &&
	[[ "$command_text" =~ $force_option || "$command_text" =~ $force_refspec ]]; then
	printf 'Blind force push refused. To update an owned PR branch after rebasing, use git push --force-with-lease.\n' >&2
	exit 2
fi
