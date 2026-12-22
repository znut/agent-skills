#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(dirname "$(realpath "${BASH_SOURCE[0]}")")"
readonly SCRIPT_DIR
source "$SCRIPT_DIR/lib/focuses.sh"
source "$SCRIPT_DIR/lib/review-base.sh"
wait_seconds=270
started=$SECONDS
readonly MAX_SLOT_ATTEMPTS=2
readonly MAX_EMBEDDED_PATCH_BYTES=$((200 * 1024))

die() { echo "error: $1" >&2; exit 1; }

usage() {
	printf 'usage: %s --sha <reviewed-sha> --cwd <worktree> --sync [--base <base-sha>] [--previous-reviewed-sha <sha>] [--ticket <number|owner/repo#number> | --spec <path|url>] [--wait <seconds>] [--provider <codex|claude|antigravity>] [--dry-run]\n' "$0"
	printf '       %s --help\n' "$0"
}

sha="" cwd="" base="" previous="" ticket="" spec="" dry_run=0 sync=0 provider="" reviewer_model="" reviewer_model_id="" reviewer_group=""
while [[ $# -gt 0 ]]; do
	case "$1" in
		--sha | --cwd | --base | --previous-reviewed-sha | --ticket | --spec | --provider | --wait)
			[[ $# -ge 2 && -n "$2" && "$2" != --* ]] || die "$1 requires a value"
			case "$1" in
				--sha) sha="$2" ;;
				--cwd) cwd="$2" ;;
				--base) base="$2" ;;
				--previous-reviewed-sha) previous="$2" ;;
				--ticket) [[ "$2" =~ ^([a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+#)?[1-9][0-9]*$ ]] || die "--ticket requires a positive issue number or owner/repo#number"; ticket="$2" ;;
				--spec) [[ "$2" != *$'\n'* ]] || die "--spec takes one path or URL"; spec="$2" ;;
				--provider) provider="$2" ;;
				--wait) [[ "$2" =~ ^[1-9][0-9]*$ ]] || die "--wait requires positive seconds"; wait_seconds=$2 ;;
			esac
			shift 2 ;;
		--dry-run) dry_run=1; shift ;;
		--sync) sync=1; shift ;;
		--help) usage; exit 0 ;;
		*) die "unknown arg \"$1\"" ;;
	esac
done

[[ -z "$ticket" || -z "$spec" ]] || die "use --ticket or --spec, not both"

case "$provider" in
	"" | claude | codex | antigravity) ;;
	*) die '--provider must be codex, claude or antigravity' ;;
esac

[[ -n "$cwd" && -d "$cwd" ]] || die "--cwd must name a directory"
cwd="$(git -C "$cwd" rev-parse --show-toplevel)" || die "--cwd must name a git worktree"
cd "$cwd"
source "$SCRIPT_DIR/../worker-draw/state-dir.sh"
source "$SCRIPT_DIR/../worker-draw/provider-gate.sh"
source "$SCRIPT_DIR/lib/review-author.sh"

reviewer_provider() {
	case "$1" in
		native | ant) echo claude ;;
		gpt | oai) echo codex ;;
		agy | gem) echo antigravity ;;
	esac
}

reviewer_gate() {
	case "$1" in
		claude) echo native ;;
		codex) echo gpt ;;
		antigravity) echo agy ;;
	esac
}

panel_provider() {
	review_author_provider "$(<"$1/provider")"
}

eligible_review_models() {
	local prov="$1" key name id group
	key="$(provider_registry_key "$(reviewer_gate "$prov")")"
	while IFS=$'\t' read -r name id group; do
		[[ -n "$name" ]] || continue
		if [[ "$prov" == antigravity ]]; then
			if [[ -n "$group" ]]; then
				! provider_group_out agy "$group" || continue
			else
				! provider_stamp_until agy > /dev/null && ! provider_quota_block_until agy > /dev/null || continue
			fi
		fi
		printf '%s\t%s\t%s\n' "$name" "$id" "$group"
	done < <(review_model_entries "$key")
}

probe_model() {
	case "$1" in
		claude) return 0 ;;
		codex) codex-child probe --model "$2" ;;
		antigravity) (cd "$cwd" && agy-child probe --model "$2") ;;
	esac
}

probe_reviewer() {
	local prov="$1" pref_group="${2:-}" name id group row
	local rows=() ordered=()
	while IFS=$'\t' read -r name id group; do
		[[ -n "$name" ]] || continue
		if [[ -n "$reviewer_model" ]]; then
			[[ "$name" == "$reviewer_model" || "$id" == "$reviewer_model" ]] || continue
		fi
		rows+=("$name"$'\t'"$id"$'\t'"$group")
	done < <(eligible_review_models "$prov" | sort -R)
	[[ "${#rows[@]}" -gt 0 ]] || return 1
	if [[ -n "$pref_group" ]]; then
		for row in "${rows[@]}"; do
			[[ "${row##*$'\t'}" == "$pref_group" ]] && ordered+=("$row")
		done
		for row in "${rows[@]}"; do
			[[ "${row##*$'\t'}" != "$pref_group" ]] && ordered+=("$row")
		done
	else
		ordered=("${rows[@]}")
	fi
	for row in "${ordered[@]}"; do
		IFS=$'\t' read -r name id group <<< "$row"
		if probe_model "$prov" "$name"; then
			reviewer_model="$name"
			reviewer_model_id="$id"
			reviewer_group="$group"
			return 0
		fi
	done
	return 1
}

reviewer_available() {
	local candidate="$1" gate models
	gate="$(reviewer_gate "$candidate")"
	[[ "$candidate" != claude ]] || command -v claude > /dev/null || return 1
	if [[ "$gate" != agy ]]; then
		! provider_out "$gate" || return 1
	fi
	models="$(eligible_review_models "$candidate")"
	[[ -n "$models" ]] || return 1
	case "$gate" in
		native) return 0 ;;
		gpt) (cd "$cwd" && codex-child available) > /dev/null 2>&1 ;;
		agy) (cd "$cwd" && agy-child available) > /dev/null 2>&1 ;;
	esac
}

select_provider() {
	local gate candidate selected selected_key selected_group agy_groups i available=()
	for gate in native gpt agy; do
		candidate="$(reviewer_provider "$gate")"
		[[ "$excluded_providers" != *" $candidate "* ]] || continue
		[[ -z "$provider" || "$candidate" == "$provider" ]] || continue
		[[ -n "$provider" ]] || ! provider_draw_disabled "$(provider_registry_key "$gate")" || continue
		reviewer_available "$candidate" || continue
		if [[ "$gate" == agy ]]; then
			agy_groups="$(eligible_review_models antigravity | cut -f3 | awk 'NF && !seen[$0]++' | paste -sd, -)"
			if [[ -n "$agy_groups" ]]; then available+=("agy:$agy_groups"); else available+=("$gate"); fi
		else
			available+=("$gate")
		fi
	done
	while [[ "${#available[@]}" -gt 0 ]]; do
		reviewer_weights="$(provider_draw_weights "${available[@]}")"
		selected="$(jq -er --argjson roll "$RANDOM" '
			first(foreach (to_entries | map(select(.value > 0)))[] as $candidate
				(0; . + $candidate.value; select(. > $roll / 32768) | $candidate.key))' <<< "$reviewer_weights" 2>/dev/null)" || break
		selected_key="${selected%%:*}"
		selected_group=""
		[[ "$selected" != *:* ]] || selected_group="${selected#*:}"
		candidate="$(reviewer_provider "$selected_key")"
		if probe_reviewer "$candidate" "$selected_group" > /dev/null 2>&1; then
			provider="$candidate"
			return 0
		fi
		for i in "${!available[@]}"; do
			if [[ "$(provider_registry_key "${available[i]%%:*}")" == "$selected_key" ]]; then
				unset 'available[i]'
				break
			fi
		done
	done
	reviewer_weights='{}'
	provider=""
}

[[ -n "$sha" ]] || die "--sha is required"
[[ "$sha" =~ ^[0-9a-f]{7,40}$ ]] || die "--sha \"$sha\" is not a lowercase hex sha (7-40 chars)"
[[ "$sync" == "1" ]] || die "--sync is required"
excluded_providers=" "
provider_pin="$provider"

if [[ -z "${REVIEW_STARTUP:-}" ]]; then
	sha="$(git rev-parse --verify --end-of-options "${sha}^{commit}")" || exit 1
	[[ "$(git rev-parse HEAD)" == "$sha" ]] || die "--sha must equal the worktree HEAD"
	[[ -z "$(git status --porcelain)" ]] || die "the reviewed worktree must be clean"
	if [[ -z "$base" ]]; then
		default_ref="$(review_default_ref "$cwd")" || die "cannot resolve default branch; pass --base"
		base="$(git -C "$cwd" merge-base "$sha" "$default_ref")" || die "cannot resolve merge-base with $default_ref"
	else
		base="$(git -C "$cwd" rev-parse --verify --end-of-options "${base}^{commit}")" || exit 1
		git -C "$cwd" merge-base --is-ancestor "$base" "$sha" || die "--base must be an ancestor of --sha"
	fi
	if [[ -n "$previous" ]]; then
		previous="$(git -C "$cwd" rev-parse --verify --end-of-options "${previous}^{commit}")" || exit 1
		[[ "$previous" != "$sha" ]] && git -C "$cwd" merge-base --is-ancestor "$previous" "$sha" ||
			die "--previous-reviewed-sha must precede --sha"
	fi
	if [[ -z "$ticket" && -z "$spec" ]]; then
		branch="$(git -C "$cwd" symbolic-ref -q --short HEAD || true)"
		if [[ "$branch" =~ ^[a-z]+/([0-9]+)- ]]; then
			ticket="${BASH_REMATCH[1]}"
		elif [[ "$(git -C "$cwd" log -1 --format=%s "$sha")" =~ \#([0-9]+) ]]; then
			ticket="${BASH_REMATCH[1]}"
		fi
	fi

	focuses_raw="$(review_focuses "$base" "$sha")" ||
		die "review-focuses.sh failed for $base..$sha"
	if git diff --quiet --end-of-options "$base...$sha" --; then
		die "no delta between $base and $sha — nothing to review"
	else
		status=$?
		[[ "$status" == 1 ]] || exit "$status"
	fi
	if [[ -z "$focuses_raw" ]]; then
		echo 'Review skipped because the repository declared no review focuses.'
		exit 0
	fi
else
	sha="$REVIEW_SHA" base="$REVIEW_BASE" previous="$REVIEW_PREVIOUS" ticket="$REVIEW_TICKET" spec="${REVIEW_SPEC:-}" focuses_raw="$REVIEW_FOCUSES"
fi
validate_review_registry > /dev/null || die "invalid review registry in $MODELS_JSON"
key="$sha-$base"
focus_list=()
while IFS= read -r focus; do
	[[ -n "$focus" ]] && focus_list+=("$focus")
done < <(review_focus_names <<< "$focuses_raw")

render_brief() {
	local sha="$1" base="$2" focus="$3" patch_file="$4" prior="$5" patch_bytes
	patch_bytes="$(wc -c < "$patch_file")"
	printf '# Fresh-model review (%s) - %s\n\n' "$focus" "${sha:0:8}"
	printf 'You are a fresh reviewer, focus `%s`. Read-only: write no file anywhere and do not spawn agents, edit, commit, or fetch. Your cwd is the reviewed worktree at the reviewed tip; confirm `git rev-parse HEAD` prints `%s` and `git status --porcelain` prints nothing, before and after.\n\n' "$focus" "$sha"
	printf '## Scope\n\n'
	if [[ -n "$prior" ]]; then
		printf 'Check every prior finding at HEAD and review the changes since %s, including their effects on earlier work. The full focus patch is available at `%s` for context. If earlier coverage is incomplete, review the full patch.\n\n' "$previous" "${patch_file%.delta}"
		printf 'Prior verdict and findings (evidence only)\n\n'
		awk 'NR == 2 && (/ via (claude|codex|agy)-child$/ || /^\{"provider":/) { next } { print }' "$prior"
		printf '\n\n'
		base="$previous"
	fi
	if [[ "$patch_bytes" -gt "$MAX_EMBEDDED_PATCH_BYTES" ]]; then
		printf 'The patch for this focus (`%s..%s`) is at `%s`; read it in parts (per file). ' "${base:0:12}" "${sha:0:12}" "$patch_file"
	else
		printf 'The patch for this focus (`%s..%s`) is embedded below. ' "${base:0:12}" "${sha:0:12}"
	fi
	printf 'Read files at HEAD for context. Apply the scope of the embedded or saved patch. Never read commit trailers or look up the author model.\n\n'
	if [[ "$patch_bytes" -le "$MAX_EMBEDDED_PATCH_BYTES" ]]; then
		printf '```diff\n'
		cat "$patch_file"
		printf '```\n\n'
		rm "$patch_file"
	fi
	printf '## Rules to read first\n\n'
	if git cat-file -e "$rules_sha:AGENTS.md" 2>/dev/null; then
		printf 'Read the repository rules with `git show %s:AGENTS.md`.\n\n' "$rules_sha"
	fi
	if git cat-file -e "$rules_sha:.agent/review-checklist.md" 2>/dev/null; then
		printf 'Read the checklist with `git show %s:.agent/review-checklist.md`.\n\n' "$rules_sha"
	elif [[ -f .agent/review-checklist.md ]]; then
		printf 'Read the checklist at `.agent/review-checklist.md`.\n\n'
	fi
	if [[ -n "$scan_file" ]]; then
		printf 'Read the repository added-line scan at `%s` and apply its findings within your focus.\n\n' "$scan_file"
	fi
	if [[ "$spec" == /* && "$spec" != "$cwd"/* && -f "$spec" ]]; then
		# A reviewer can read only its own checkout.
		printf 'The spec, from `%s`:\n\n<spec>\n%s\n</spec>\n\n' "$spec" "$(cat "$spec")"
	elif [[ -n "$spec" ]]; then
		printf 'Read the spec at `%s`.\n\n' "$spec"
	elif [[ "$ticket" == *#* ]]; then
		printf 'Read ticket #%s with `gh issue view %s --repo %s --json title,body,comments`.\n\n' "${ticket##*#}" "${ticket##*#}" "${ticket%#*}"
	elif [[ -n "$ticket" ]]; then
		printf 'Read ticket #%s with `gh issue view %s --json title,body,comments`.\n\n' "$ticket" "$ticket"
	fi
	printf 'Apply the task Goal and the repository coding and review guidelines across real callers. Report only real blockers — never speculative races, harmless retry skew, style nits, or defensive bloat.\n\n'
	printf '## Verdict\n\n'
	printf 'Write nothing and start your final message with exactly `PASS` or `BLOCK`. Then start a line with `Consumers:` and list them. For each BLOCK, give the file and line, the defect and how to verify it. The launcher publishes the verdict as `.review-verdicts/%s-%s.md`.\n' "$key" "$focus"
}

common_dir="$(git -C "$cwd" rev-parse --path-format=absolute --git-common-dir)"
briefs_dir="$common_dir/.review-briefs"
panel_dir="$common_dir/.review-panel"
verdict_dir="$common_dir/.review-verdicts"
slot_reused() {
	[[ -f "$verdict_dir/${key}-$2.md" ]] && return 0
	slot_live "$1"
}

slot_live() {
	[[ ! -f "$1/done" && -s "$1/pid" ]] && kill -0 "$(cat "$1/pid")" 2>/dev/null
}

render_briefs() {
	local focus patch_file rules_sha default_ref scan_file="" previous_scopes="" prior
	if [[ -n "$previous" && "$previous" != "$base" ]] &&
		git merge-base --is-ancestor "$base" "$previous" &&
		git diff --quiet "$previous" "$sha" -- scripts/review-focuses.sh AGENTS.md .agent/review-checklist.md; then
		previous_scopes="$(review_focuses "$base" "$previous")" || previous_scopes=""
	fi
	default_ref="$(review_default_ref "$cwd" || true)"
	rules_sha="$(git rev-parse --verify "${default_ref:-$base}")"
	mkdir -p "$briefs_dir"
	if [[ -f scripts/review-grep.sh ]]; then
		scan_file="$briefs_dir/${key}-added-lines.txt"
		bash scripts/review-grep.sh "$base" "$sha" > "$scan_file" ||
			die "review-grep.sh failed for $base..$sha"
	fi
	for focus in "${focus_list[@]}"; do
		if [[ "$dry_run" == 0 ]] && slot_reused "$panel_dir/$key/$focus" "$focus"; then continue; fi
		patch_file="$briefs_dir/${key}-${focus}.patch"
		review_focus_diff "$base" "$sha" "$focus" "$focuses_raw" > "$patch_file"
		prior="$verdict_dir/$previous-$base-$focus.md"
		if [[ "$previous_scopes" == "$focuses_raw" && -s "$prior" ]] &&
			head -n 1 "$prior" | grep -qxE 'PASS|BLOCK' && grep -q '^Consumers:' "$prior"; then
			review_focus_diff "$previous" "$sha" "$focus" "$focuses_raw" > "$patch_file.delta"
			if (( $(wc -c < "$patch_file.delta") + $(wc -c < "$prior") < $(wc -c < "$patch_file") )); then
				patch_file="$patch_file.delta"
			else
				rm "$patch_file.delta"
				prior=""
			fi
		else
			prior=""
		fi
		render_brief "$sha" "$base" "$focus" "$patch_file" "$prior" > "$briefs_dir/${key}-${focus}.md"
	done
}

print_native_panel() {
	local pairs="" focus
	for focus in "${focus_list[@]}"; do
		if slot_reused "$panel_dir/$key/$focus" "$focus"; then continue; fi
		pairs="$pairs $focus=$briefs_dir/${key}-${focus}.md"
	done
	printf 'native-panel%s\n' "$pairs"
}

if [[ -z "${REVIEW_STARTUP:-}" && "$dry_run" == 0 ]]; then
	mkdir -p "$panel_dir/$key"
	launch_args=(--cwd "$cwd" --sync --sha "$sha")
	[[ -z "$provider_pin" ]] || launch_args+=(--provider "$provider_pin")
	remaining=$((wait_seconds - SECONDS + started))
	REVIEW_SHA="$sha" REVIEW_BASE="$base" REVIEW_PREVIOUS="$previous" REVIEW_TICKET="$ticket" REVIEW_SPEC="$spec" REVIEW_FOCUSES="$focuses_raw" \
	perl -MPOSIX=setsid -MFcntl=:flock -MFile::Temp=tempfile - "$panel_dir/$key/start.lock" "$remaining" "$SCRIPT_DIR/spawn-reviewer.sh" "${launch_args[@]}" <<'LAUNCH' || exit $?
my ($lock_path, $seconds, @args) = @ARGV;
my ($output) = tempfile(UNLINK => 1);
my ($errors) = tempfile(UNLINK => 1);
my $pid = fork();
defined $pid or die "fork: $!";
if ($pid == 0) {
    setsid() >= 0 or die "setsid: $!";
    open STDIN, "<", "/dev/null" or die $!;
    open STDOUT, ">&", $output or die $!;
    open STDERR, ">&", $errors or die $!;
    open my $lock, ">>", $lock_path or die $!;
    flock $lock, LOCK_EX or die $!;
    $ENV{REVIEW_STARTUP} = 1;
    system "bash", @args;
    exit($? == -1 || ($? & 127) ? 1 : $? >> 8);
}
sub pending { print "review still running, call again\n"; exit 75 }
pending() if $seconds <= 0;
$SIG{ALRM} = \&pending;
alarm $seconds;
waitpid($pid, 0);
my $status = $?;
alarm 0;
seek $output, 0, 0 or die $!;
print while <$output>;
seek $errors, 0, 0 or die $!;
print STDERR while <$errors>;
exit($status & 127 ? 1 : $status >> 8);
LAUNCH
	remaining=$((wait_seconds - SECONDS + started))
	(( remaining >= 0 )) || remaining=0
	if ! verdict_paths="$(cd "$cwd" && bash "$SCRIPT_DIR/wait-verdicts.sh" "$sha" "$base" --launched --timeout "$remaining" "${focus_list[@]}" 2>&1)"; then
		case "$verdict_paths" in
			"error: timed out after "*) echo 'review still running, call again'; exit 75 ;;
			*) echo "$verdict_paths" >&2; exit 1 ;;
		esac
	fi
	passed=1
	while IFS= read -r path; do
		focus="${path##*/"$key"-}"
		printf '== %s == %s\n' "${focus%.md}" "$path"
		cat "$path"
		[[ "$(head -n1 "$path")" == PASS ]] || passed=0
	done <<< "$verdict_paths"
	if [[ "$passed" == 1 ]]; then
		branch="$(git -C "$cwd" branch --show-current 2>/dev/null || true)"
		[[ -n "$branch" ]] || branch="$(git -C "$cwd" for-each-ref --points-at "$sha" --format='%(refname:short)' refs/heads 2>/dev/null | head -n1)"
		[[ -z "$branch" ]] || (cd "$cwd" && bash "$SCRIPT_DIR/../launchers/model-runs.sh" review "$branch" "" "$base" > /dev/null) || true
	fi
	exit 0
fi
unset REVIEW_STARTUP REVIEW_SHA REVIEW_BASE REVIEW_PREVIOUS REVIEW_TICKET REVIEW_SPEC REVIEW_FOCUSES
if [[ "$dry_run" == 0 ]]; then
	needs_launch=0
	for focus in "${focus_list[@]}"; do
		slot_reused "$panel_dir/$key/$focus" "$focus" || needs_launch=1
	done
	[[ "$needs_launch" == 1 ]] || exit 0
fi

prior_key=""
if [[ -n "$previous" ]] && prior_base="$(git -C "$cwd" merge-base "$previous" "$base")"; then
	prior_key="$previous-$prior_base"
fi

retained=0
for panel_key in "$key" "$prior_key"; do
	[[ -n "$panel_key" ]] || continue
	for focus in "${focus_list[@]}"; do
		[[ "$dry_run" == 1 ]] || ! slot_reused "$panel_dir/$key/$focus" "$focus" || continue
		prior_dir="$panel_dir/$panel_key/$focus"
		[[ -s "$prior_dir/provider" ]] || continue
		if [[ "$panel_key" == "$key" ]]; then
			[[ -f "$prior_dir/pid" ]] || continue
		else
			[[ -f "$prior_dir/done" ]] || continue
		fi
		prior_provider="$(panel_provider "$prior_dir")" || continue
		[[ "$excluded_providers" != *" $prior_provider "* ]] || continue
		if ! reviewer_available "$prior_provider"; then
			echo "panel provider $prior_provider is ineligible; redrawing" >&2
			excluded_providers+="$prior_provider "
			if [[ "$provider" == "$prior_provider" ]]; then
				provider=""
				provider_pin=""
			fi
			continue
		fi
		prior_model=""
		prior_full_model=""
		[[ ! -s "$prior_dir/model" ]] || prior_model="$(cat "$prior_dir/model")"
		[[ ! -s "$prior_dir/full-model" ]] || prior_full_model="$(cat "$prior_dir/full-model")"
		matched_name="" matched_id="" matched_group=""
		while IFS=$'\t' read -r name id group; do
			if [[ -n "$prior_full_model" ]]; then
				[[ "$id" == "$prior_full_model" ]] || continue
			elif [[ "$prior_provider" != antigravity && -n "$prior_model" ]]; then
				[[ "$name" == "$prior_model" ]] || continue
			else
				continue
			fi
			matched_name="$name" matched_id="$id" matched_group="$group"
			break
		done < <(eligible_review_models "$prior_provider")
		if [[ -z "$matched_name" ]]; then
			echo "retained $prior_provider model is ineligible; redrawing" >&2
			continue
		fi
		[[ -z "$provider" || "$provider" == "$prior_provider" ]] || die 'an eligible panel must keep its original provider'
		provider="$prior_provider"
		reviewer_model="$matched_name"
		reviewer_model_id="$matched_id"
		reviewer_group="$matched_group"
		retained=1
		break
	done
	[[ "$retained" == 0 ]] || break
	[[ "$excluded_providers" == " " ]] || break
done
if [[ "$retained" == 0 ]]; then select_provider; fi

render_briefs

if [[ "$dry_run" == "1" ]]; then
	[[ -z "${reviewer_weights:-}" ]] || printf 'weights %s\n' "$reviewer_weights"
	if [[ -n "$provider" ]]; then
		printf 'draw: %s (%s)\n' "$provider" "$reviewer_model"
	else
		printf 'draw: native-panel\n'
	fi
	for focus in "${focus_list[@]}"; do
		printf 'brief: %s\n' "$briefs_dir/${key}-${focus}.md"
	done
	exit 0
fi

resume_session_for() {
	local focus="$1" provider="$2" model="$3" prior_dir="$panel_dir/$prior_key/$focus"
	[[ -n "$prior_key" && -f "$prior_dir/done" ]] || return 0
	[[ -f "$prior_dir/provider" && -f "$prior_dir/model" ]] || return 0
	[[ "$(panel_provider "$prior_dir")" == "$provider" ]] || return 0
	[[ "$(cat "$prior_dir/model")" == "$model" ]] || return 0
	if [[ "$provider" == antigravity ]]; then
		[[ -s "$prior_dir/full-model" && "$(cat "$prior_dir/full-model")" == "$reviewer_model_id" ]] || return 0
	fi
	local session
	session="$("$(child_command "$provider")" result "$prior_dir" 2>/dev/null | jq -r '.session_id // empty' 2>/dev/null || true)"
	[[ -n "$session" ]] && printf '%s\n' "$session"
	return 0
}

child_command() {
	case "$1" in
		claude) echo claude-child ;;
		codex) echo codex-child ;;
		antigravity) echo agy-child ;;
	esac
}

slot_attempts() { cat "$1/attempts" 2>/dev/null || echo 0; }

answered() {
	if [[ "$2" == "codex" || "$2" == "antigravity" ]]; then [[ -s "$1/last-message" ]]
	else jq -e '.is_error == false' "$1/result.json" > /dev/null 2>&1
	fi
}
refund_provider_error() {
	local out="$1" attempts
	[[ -f "$out/exit-code" ]] && ! answered "$out" "$2" || return 0
	attempts="$(slot_attempts "$out")"
	rm -f "$out/exit-code" || return 1
	if [[ "$attempts" -gt 0 ]]; then
		echo "$((attempts - 1))" > "$out/attempts" || return 1
	fi
	echo "$2 provider error on $(basename "$out") panel for ${sha:0:8}; not counted as an attempt" >&2
}

spawn_group() {
	local provider="$1" model="$2" focus out out_parent="$panel_dir/$key" attempts session session8 base8 resume_args finished_provider exhausted=0
	mkdir -p "$out_parent" || return 1
	for focus in "${focus_list[@]}"; do
		out="$out_parent/$focus"
		slot_reused "$out" "$focus" && continue
		if [[ -f "$out/pid" ]]; then
			touch "$out/done" || return 1
			if [[ -s "$out/provider" ]] && finished_provider="$(panel_provider "$out")"; then
				refund_provider_error "$out" "$finished_provider" || return 1
			fi
		fi
		[[ "$(slot_attempts "$out")" -lt "$MAX_SLOT_ATTEMPTS" ]] || {
			echo "$focus panel for ${sha:0:8} finished $MAX_SLOT_ATTEMPTS attempts with no published verdict; not relaunching" >&2
			exhausted=1
		}
	done
	[[ "$exhausted" == "0" ]] || native_fallback
	if [[ "$provider" == antigravity && -n "$reviewer_group" ]] && provider_group_out agy "$reviewer_group"; then
		return 1
	fi
	for focus in "${focus_list[@]}"; do
		out="$out_parent/$focus"
		resume_args=()
		if slot_reused "$out" "$focus"; then
			echo "reusing $focus panel for ${sha:0:8}" >&2
			continue
		fi
		attempts="$(slot_attempts "$out")"
		if [[ "$attempts" -eq 0 ]]; then
			session="$(resume_session_for "$focus" "$provider" "$model")" || return 1
		else
			session=""
			printf '\nYour previous attempt was not published: its first line must be exactly `PASS` or `BLOCK`, and a later line must start with `Consumers:`.\n' >> "$briefs_dir/${key}-${focus}.md" || return 1
			echo "fresh $focus session for ${sha:0:8} (attempt $((attempts + 1)))" >&2
		fi
		if [[ -n "$session" ]]; then
			resume_args=(--resume "$session")
			session8="${session:0:8}"
			base8="${previous:0:8}"
			echo "resumed $focus session $session8 from $base8" >&2
		fi
		mkdir -p "$out" || return 1
		rm -f "$out/full-model" "$out/last-message" "$out/verdict.md" \
			"$out/result.json" "$out/result.jsonl" || return 1
		echo $((attempts + 1)) > "$out/attempts" || return 1
		if ! AGENT_REVIEW_SHA="$sha" AGENT_REVIEW_BASE="$base" AGENT_REVIEW_FOCUS="$focus" \
			AGENT_CLAUDE_ALLOWED_TOOLS_EXTRA= "$(child_command "$provider")" run --model "$model" --agent reviewer --effort high \
			--cwd "$cwd" --prompt-file "$briefs_dir/${key}-${focus}.md" --out "$out" \
			${resume_args[@]+"${resume_args[@]}"} > /dev/null; then
			echo "$attempts" > "$out/attempts"
			return 1
		fi
	done
}

native_fallback() {
	print_native_panel
	printf 'publish: save each reviewer final message to a file, then write-verdict %s %s <focus> <file>\n' "$sha" "$base"
	echo 'error: --sync could not start an automatic reviewer panel; use the native-panel instructions' >&2
	exit 1
}

while [[ -n "$provider" ]]; do
	if spawn_group "$provider" "$reviewer_model"; then exit 0; fi
	[[ -z "$provider_pin" ]] || native_fallback
	echo "panel provider $provider could not start; redrawing" >&2
	excluded_providers+="$provider "
	provider=""
	reviewer_model=""
	reviewer_model_id=""
	reviewer_group=""
	select_provider
done
native_fallback
