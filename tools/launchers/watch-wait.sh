check_watch_wait_limit() {
	if [[ "${1:-}" =~ ^[1-9][0-9]*$ ]] && [ "$1" -gt 0 ] 2>/dev/null; then
		return 0
	fi
	printf '%s requires a positive integer in seconds\n' "${2:---max-wait}" >&2
	return 2
}

parse_child_wait_limit() {
	case "$#" in
		1) printf '0\n' ;;
		3)
			if [[ "$2" == --max-wait ]]; then
				check_watch_wait_limit "$3" || return $?
				printf '%s\n' "$3"
				return 0
			fi
			return 2
			;;
		*) return 2 ;;
	esac
}

wait_for_next_poll_or_exit() {
	local limit="$1" started="$2" message="$3" interval=20 remaining
	if [[ "$limit" != 0 ]]; then
		remaining=$((limit - (SECONDS - started)))
		if (( remaining <= 0 )); then
			printf '%s\n' "$message"
			exit 0
		fi
		if (( remaining < interval )); then
			interval="$remaining"
		fi
	fi
	sleep "$interval"
}
