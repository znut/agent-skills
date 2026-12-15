
# shellcheck source=state-dir.sh
source "$(dirname "${BASH_SOURCE[0]}")/state-dir.sh"
# shellcheck source=models.sh
source "$(dirname "${BASH_SOURCE[0]}")/models.sh"
# shellcheck source=provider-quota.sh
source "$(dirname "${BASH_SOURCE[0]}")/provider-quota.sh"

readonly PROVIDER_DEFAULT_OUT_SECONDS=18000

provider_stamp_file() {
	printf '%s/providers/%s%s-unavailable.stamp\n' "$AGENT_STATE_DIR" "$1" "${2:+-$2}"
}

provider_valid() {
	case "$1" in
		native | gpt | agy) ;;
		*) return 1 ;;
	esac
}

provider_stamp_until() {
	local file epoch written
	file="$(provider_stamp_file "$1" "${2:-}")"
	[[ -f "$file" ]] || return 1
	epoch="$(cat "$file" 2>/dev/null || echo 0)"
	[[ "$epoch" =~ ^[0-9]+$ && "$epoch" -gt "$(date +%s)" ]] || return 1
	written="$(stat -f %m "$file" 2>/dev/null || stat -c %Y "$file" 2>/dev/null)" || written=""
	if [[ "$written" =~ ^[0-9]+$ ]] && provider_quota_recovers_stamp "$1" "${3:-${2:-}}" "$written"; then return 1; fi
	printf '%s\n' "$epoch"
}

provider_group_out() {
	provider_stamp_until "$1" "" "$2" > /dev/null || provider_stamp_until "$1" "$2" > /dev/null || provider_quota_block_until "$1" "$2" > /dev/null
}

provider_out() {
	if [[ "$1" == agy ]]; then
		local group found=""
		while IFS= read -r group; do
			[[ -n "$group" ]] || continue
			found=1
			provider_group_out agy "$group" || return 1
		done < <(provider_quota_groups gem)
		[[ -n "$found" ]] && return 0
	fi
	provider_stamp_until "$1" > /dev/null || provider_quota_block_until "$1" > /dev/null
}

provider_available() {
	provider_out "$1" && return 1
	provider_cli_available "$1"
}

# oai and gem are runnable iff the caller listed them in --providers (DRAW_PROVIDERS,
# comma list). Unset: no check (the caller passes its own checks' results).
provider_listed() {
	[[ -z "${DRAW_PROVIDERS+x}" ]] && return 0
	case ",$DRAW_PROVIDERS," in *",$1,"*) return 0 ;; *) return 1 ;; esac
}

provider_cli_available() {
	case "$1" in
		native) return 0 ;;
		gpt) provider_listed oai ;;
		agy) provider_listed gem ;;
	esac
}

provider_group_back_at() {
	local quota stamp pstamp v best=""
	provider_quota_snapshot "$1" || true
	pstamp="$(provider_stamp_until "$1" "" "$2" || true)"
	stamp="$(provider_stamp_until "$1" "$2" || true)"
	quota="$(provider_quota_block_until "$1" "$2" || true)"
	for v in "$pstamp" "$stamp" "$quota"; do
		[[ -n "$v" ]] || continue
		if [[ -z "$best" || "$v" -gt "$best" ]]; then best="$v"; fi
	done
	printf '%s\n' "$best"
}

provider_back_at() {
	local quota stamp
	provider_quota_snapshot "$1" || true
	if [[ "$1" == agy ]]; then
		local group gback earliest="" all_out=1 found=""
		while IFS= read -r group; do
			[[ -n "$group" ]] || continue
			found=1
			gback="$(provider_group_back_at agy "$group")"
			if [[ -z "$gback" ]]; then
				all_out=0
				break
			fi
			if [[ -z "$earliest" || "$gback" -lt "$earliest" ]]; then earliest="$gback"; fi
		done < <(provider_quota_groups gem)
		if [[ -n "$found" ]]; then
			[[ "$all_out" == 1 ]] && printf '%s\n' "$earliest"
			return 0
		fi
	fi
	stamp="$(provider_stamp_until "$1" || true)"
	quota="$(provider_quota_block_until "$1" || true)"
	if [[ -n "$quota" && -n "$stamp" ]]; then
		[[ "$quota" -gt "$stamp" ]] && printf '%s\n' "$quota" || printf '%s\n' "$stamp"
	else
		printf '%s\n' "${quota:-$stamp}"
	fi
}

provider_write_epoch() {
	local file="$1" tmp
	tmp="$(mktemp "$file.XXXXXX")" || return
	if printf '%s\n' "$2" > "$tmp" && mv -f "$tmp" "$file"; then return 0; fi
	rm -f "$tmp"
	return 1
}

provider_mark_unavailable() {
	local epoch="${2:-$(($(date +%s) + PROVIDER_DEFAULT_OUT_SECONDS))}" group="${3:-}" stopped="${4:-}" file
	provider_valid "$1" || return 2
	[[ "$epoch" =~ ^[0-9]+$ ]] || return 2
	if [[ "$1" == agy && -z "$group" ]]; then
		while IFS= read -r group; do provider_mark_unavailable agy "$epoch" "$group" "$stopped" || return; done < <(provider_quota_groups gem)
		return
	fi
	file="$(provider_stamp_file "$1" "$group")"
	mkdir -p "$(dirname "$file")" || return
	provider_write_epoch "$file" "$epoch" || return
	[[ -z "$stopped" ]] || provider_write_epoch "$file.stopped" "$stopped"
}

provider_time() {
	date -u -r "$1" '+%Y-%m-%dT%H:%MZ' 2> /dev/null || date -u -d "@$1" '+%Y-%m-%dT%H:%MZ'
}

provider_out_summary() {
	local p at group listed line="" sep=""
	for p in native gpt agy; do
		case "$p" in native) listed=ant ;; gpt) listed=oai ;; agy) listed=gem ;; esac
		provider_listed "$listed" || continue
		if provider_draw_disabled "$listed"; then
			line+="${sep}$p disabled (max=0)"
			sep="; "
			continue
		fi
		at="$(provider_back_at "$p")"
		if [[ -n "$at" ]]; then
			line+="$sep$p back at $(provider_time "$at")"
		else
			case "$p" in
				native) line+="${sep}native available" ;;
				gpt) line+="${sep}gpt back when the codex CLI is logged in" ;;
				agy)
					line+="${sep}agy available when signed in"
					while IFS= read -r group; do
						at="$(provider_group_back_at agy "$group")"
						[[ -z "$at" ]] || line+=" ($group back at $(provider_time "$at"))"
					done < <(provider_quota_groups gem)
					;;
			esac
		fi
		sep="; "
	done
	printf '%s\n' "$line"
}

cell_skip_file() { printf '%s/providers/cell-skips/%s@%s\n' "$AGENT_STATE_DIR" "$1" "$2"; }

cell_skipped() {
	local file epoch
	file="$(cell_skip_file "$1" "$2")"
	epoch="$(cat "$file" 2>/dev/null || echo 0)"
	[[ "$epoch" =~ ^[0-9]+$ && "$epoch" -gt "$(date +%s)" ]]
}

cell_skip_today() {
	local now
	now="$(date +%s)"
	mkdir -p "$(dirname "$(cell_skip_file "$1" "$2")")"
	printf '%s\n' "$((now - now % 86400 + 86400))" > "$(cell_skip_file "$1" "$2")"
}
