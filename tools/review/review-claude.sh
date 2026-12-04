#!/usr/bin/env bash
set -euo pipefail

die() { printf 'review-claude: %s\n' "$*" >&2; exit 2; }
valid_sha() { printf '%s\n' "$1" | grep -Eq '^[0-9a-f]{40}$'; }
review_json_schema='{"type":"object","properties":{"status":{"type":"string","enum":["PASS","BLOCK","ERROR"]},"consumers":{"type":"array","items":{"type":"string"}},"findings":{"type":"array","items":{"type":"string"}},"not_built_yet":{"type":"array","items":{"type":"string"}}},"required":["status","consumers","findings","not_built_yet"],"additionalProperties":false}'

publish_verdict() {
	local result_json=$1 source_verdict=$2 published_verdict=$3 provenance=$4
	jq -er 'select(.result | type == "string" and length > 0) | .result' "$result_json" > "$source_verdict" || die "Claude returned no final verdict text"
	local status findings_count
	status=$(jq -er '.structured_output.status' "$result_json" 2>/dev/null) || die "Claude result missing structured status"
	case "$status" in PASS|BLOCK|ERROR) ;; *) die "invalid Claude verdict status" ;; esac
	jq -e '.structured_output.findings | type == "array"' "$result_json" >/dev/null 2>&1 || die "Claude result missing structured findings"
	jq -e '.structured_output.consumers | type == "array"' "$result_json" >/dev/null 2>&1 || die "Claude result missing structured consumers"
	jq -e '.structured_output.not_built_yet | type == "array"' "$result_json" >/dev/null 2>&1 || die "Claude result missing structured not_built_yet"
	findings_count=$(jq -er '.structured_output.findings | length' "$result_json")
	[ "$status" != BLOCK ] || [ "$findings_count" -gt 0 ] || status=ERROR
	{
		printf '%s\n%s\n' "$status" "$provenance"
		printf '\nConsumers:\n'
		jq -r '.structured_output.consumers[] | "- " + .' "$result_json"
		printf '\nFindings:\n'
		jq -r '.structured_output.findings[] | "- " + .' "$result_json"
		printf '\nNot built yet:\n'
		jq -r '.structured_output.not_built_yet[] | "- " + .' "$result_json"
	} > "$published_verdict"
	printf '%s\n' "$status"
}

if [[ ${1:-} == --help ]]; then
	printf 'usage: %s --focus <focus> --worktree <checkout> --base-sha <base> --rules-sha <rules> --reviewed-sha <head> --contract-file <file> --comm-file <file> [--resume <session-id> --previous-reviewed-sha <sha>]\n' "$0"
	exit 0
fi

focus="" worktree="" base_sha="" rules_sha="" reviewed_sha="" contract_file="" comm_file="" session_id="" previous_sha=""
while [ "$#" -gt 0 ]; do
	[ "$#" -ge 2 ] || die "$1 needs a value"
	case "$1" in
		--focus) focus="$2" ;;
		--worktree) worktree="$2" ;;
		--base-sha) base_sha="$2" ;;
		--rules-sha) rules_sha="$2" ;;
		--reviewed-sha) reviewed_sha="$2" ;;
		--contract-file) contract_file="$2" ;;
		--comm-file) comm_file="$2" ;;
		--resume) session_id="$2" ;;
		--previous-reviewed-sha) previous_sha="$2" ;;
		*) die "unknown option: $1" ;;
	esac
	shift 2
done
script_dir=$(dirname "$(realpath "${BASH_SOURCE[0]}")")
source "$script_dir/lib/focuses.sh"
valid_review_focus "$focus" || die "--focus must be a valid review focus"
case "$worktree" in /*) ;; *) die "--worktree must be absolute" ;; esac
[ -d "$worktree" ] && [ "$(cd "$worktree" && pwd -P)" = "$worktree" ] || die "worktree must exist at its canonical path"
case "$contract_file" in /*) ;; *) die "--contract-file must be absolute" ;; esac
[ -f "$contract_file" ] || die "contract file is missing"
case "$comm_file" in /*) ;; *) die "--comm-file must be absolute" ;; esac
[ -f "$comm_file" ] || die "comm skill file is missing"
valid_sha "$base_sha" && valid_sha "$rules_sha" && valid_sha "$reviewed_sha" || die "base, rules and reviewed SHAs must be full lowercase commit IDs"
cd "$worktree"
[ "$(git rev-parse --show-toplevel)" = "$worktree" ] || die "worktree must name the checkout root"
common=$(git rev-parse --path-format=absolute --git-common-dir)
[ "$(git rev-parse --absolute-git-dir)" != "$common" ] || die "review requires an assigned linked worktree"
source "$script_dir/../worker-draw/state-dir.sh"
source "$script_dir/../worker-draw/models.sh"
source "$script_dir/lib/review-author.sh"
review_author "$worktree" codex
review_is_independent claude sonnet || die "Claude review requires a different model from the last coder"
branch=$(git symbolic-ref -q --short HEAD) || die "worktree must be on a branch"
assert_tip() {
	[ "$(git rev-parse HEAD)" = "$reviewed_sha" ] || die "HEAD does not equal the reviewed SHA"
	[ -z "$(git status --porcelain)" ] || die "worktree must be clean"
}
assert_tip
for commit_sha in "$base_sha" "$rules_sha"; do
	git cat-file -e "$commit_sha^{commit}" 2>/dev/null || die "base or rules SHA is not a commit"
done
git merge-base --is-ancestor "$base_sha" "$reviewed_sha" || die "base SHA must be an ancestor of the reviewed SHA"
rule_files=()
for file in AGENTS.md .agent/writing-rules.md .agent/review-checklist.md; do
	if git cat-file -e "$rules_sha:$file" 2>/dev/null || [ -f "$file" ]; then
		rule_files+=("$file")
	fi
done
clean_claude="$script_dir/lib/run-clean-claude.sh"
run_root="$common/.review-claude"
verdict_file="$common/.review-verdicts/$reviewed_sha-$base_sha-$focus.md"
[ ! -e "$verdict_file" ] || die "verdict already exists for this head, base and focus; inspect it before retrying"
round=1
diff_base="$base_sha"
session_args=()
if [ -n "$session_id$previous_sha" ]; then
	valid_sha "$previous_sha" && [ -n "$session_id" ] || die "resume needs both session ID and previous reviewed SHA"
	printf '%s\n' "$session_id" | grep -Eq '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' || die "Claude session ID must be a UUID"
	prior="$run_root/$previous_sha/$focus/$session_id"
	if [ ! -d "$prior" ]; then
		prior="$worktree/.reports/review-claude/$previous_sha/$focus/$session_id"
	fi
	[ -f "$prior/request.json" ] && [ -f "$prior/review.json" ] || die "original review record is missing"
	jq -e --arg session "$session_id" --arg worktree "$worktree" --arg branch "$branch" \
		--arg focus "$focus" --arg base "$base_sha" --arg rules "$rules_sha" --arg previous "$previous_sha" --rawfile contract "$contract_file" --rawfile comm "$comm_file" '
		.session_id == $session and .worktree == $worktree and .branch == $branch and
		.base_sha == $base and .rules_sha == $rules and .reviewed_sha == $previous and
		.contract == $contract and .comm == $comm and .focus == $focus and .round == 1
	' "$prior/request.json" >/dev/null || die "fold must retain the original session, worktree, branch, base, rules, contract and comm skill"
	jq -e --arg session "$session_id" --arg previous "$previous_sha" '
		.session_id == $session and .reviewed_sha == $previous and (.status == "PASS" or .status == "BLOCK")
	' "$prior/review.json" >/dev/null || die "only a completed PASS or BLOCK can resume for the one fold"
	git merge-base --is-ancestor "$previous_sha" "$reviewed_sha" || die "previous review is not an ancestor of this fold"
	[ "$previous_sha" != "$reviewed_sha" ] || die "fold must name a new commit"
	round=2
	diff_base="$previous_sha"
	session_args=(--resume "$session_id")
else
	session_id=$(uuidgen | tr '[:upper:]' '[:lower:]')
	session_args=(--session-id "$session_id")
fi
required=$(review_focuses "$base_sha" "$reviewed_sha") || die "focus derivation failed"
review_focus_names <<< "$required" | grep -Fxq -- "$focus" || die "$focus is not required by the branch"
run_dir="$run_root/$reviewed_sha/$focus/$session_id"
printf '%s\n' "$session_id" | grep -Eq '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' || die "Claude session ID must be a UUID"
focus_dir="$run_root/$reviewed_sha/$focus"
mkdir -p "$focus_dir"
active_claim="$focus_dir/.active"
mkdir "$active_claim" 2>/dev/null || die "active or incomplete $focus review claim at $active_claim; inspect it before retrying"
trap 'rm -f "$active_claim/session-id"; rmdir "$active_claim"' EXIT
printf '%s\n' "$session_id" > "$active_claim/session-id"
[ ! -e "$verdict_file" ] || die "verdict already exists for this head, base and focus; inspect it before retrying"
claude_config_dir="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
case "$claude_config_dir" in /*) ;; *) die "CLAUDE_CONFIG_DIR must be absolute" ;; esac
shopt -s nullglob
transcripts=("$claude_config_dir"/projects/*/"$session_id.jsonl")
shopt -u nullglob
if [ "$round" -eq 1 ]; then
	[ "${#transcripts[@]}" -eq 0 ] || die "new reviewer session already exists"
else
	[ "${#transcripts[@]}" -eq 1 ] || die "original reviewer transcript is unavailable or ambiguous"
fi
auth=$(bash "$clean_claude" claude auth status --json) || die "cannot verify Claude authentication"
printf '%s' "$auth" | jq -e '.loggedIn == true and .authMethod == "claude.ai" and .subscriptionType == "max" and .apiProvider == "firstParty"' >/dev/null || die "Claude must use first-party Max authentication"
attempt=1
while ! mkdir "$run_dir" 2>/dev/null; do
	[ -e "$run_dir" ] || die "cannot create review run dir at $run_dir"
	attempt=$((attempt + 1))
	[ "$attempt" -le 20 ] || die "too many retry attempts for $reviewed_sha/$focus/$session_id"
	run_dir="$run_root/$reviewed_sha/$focus/$session_id-a$attempt"
done
source_verdict="$run_dir/verdict.md"
jq -n --arg session "$session_id" --arg worktree "$worktree" --arg branch "$branch" \
	--arg base "$base_sha" --arg rules "$rules_sha" --arg reviewed "$reviewed_sha" --arg previous "$previous_sha" \
	--arg focus "$focus" --argjson round "$round" --rawfile contract "$contract_file" --rawfile comm "$comm_file" \
	'{focus:$focus,session_id:$session,worktree:$worktree,branch:$branch,base_sha:$base,rules_sha:$rules,reviewed_sha:$reviewed,previous_reviewed_sha:$previous,round:$round,contract:$contract,comm:$comm}' > "$run_dir/request.json"
mkdir -p "$run_dir/rules"
for file in "${rule_files[@]}"; do
	mkdir -p "$run_dir/rules/$(dirname "$file")"
	if git cat-file -e "$rules_sha:$file" 2>/dev/null; then
		git show "$rules_sha:$file" > "$run_dir/rules/$file"
	else
		cp "$file" "$run_dir/rules/$file"
	fi
done
cp "$comm_file" "$run_dir/rules/comm.md"
review_focus_diff "$base_sha" "$reviewed_sha" "$focus" "$required" > "$run_dir/diff.patch"
if [ -f scripts/review-grep.sh ]; then
	bash scripts/review-grep.sh "$base_sha" "$reviewed_sha" > "$run_dir/added-lines.txt" ||
		die "added-line scan failed"
fi
{
	printf 'Focus: %s\nDiff base: %s\nWorktree: %s\nRules SHA: %s\nReviewed SHA: %s\n' "$focus" "$base_sha" "$worktree" "$rules_sha" "$reviewed_sha"
	printf '\nRead the patch for your focus at %s/diff.patch and apply the repository rules present in %s/rules. Never read ANY file under .claude/ or .pi/, including settings, hooks, overlays and agent definitions.\n' "$run_dir" "$run_dir"
	if [ -f "$run_dir/added-lines.txt" ]; then
		printf 'Read the repository added-line scan at %s/added-lines.txt and apply its findings within your focus.\n' "$run_dir"
	fi
	printf 'Review ONLY with Read, Grep and Glob. These launcher restrictions supersede any Bash, Skill, Write or publication mechanics in frozen rules or the task contract. The launcher verifies clean exact HEAD before and after review and publishes your final response. Do not execute checks, create worktrees, mutate files/refs, or request other tools; assess the supplied validation evidence instead.\n'
	printf 'Do not read reports or verdicts from other reviewers. You may read your own prior verdict on a fold. Do not invoke or delegate to another model.\n'
	if [ "$round" -eq 2 ]; then printf 'This is the one fold review. The patch covers your focus; the commits since your last review are %s..%s (start there, then review the rest), keeping your own verdict at %s/published-verdict.md as context.\n' "$previous_sha" "$reviewed_sha" "$prior"; fi
	printf 'Return structured output: status is PASS, BLOCK or ERROR; consumers is the checklist consumer list; findings gives the path, line, defect and verification for each BLOCK. Leave not_built_yet empty. A BLOCK must name at least one finding.\n'
	printf '\nTask contract:\n'
	cat "$contract_file"
} > "$run_dir/prompt.md"
agent_definition=$(jq -cn '{"codex-reviewer":{description:"Independent review of the supplied focus",prompt:"Apply the supplied frozen review rules and contract directly using only Read, Grep and Glob. Never delegate or consult another model. Never read ANY file under .claude/ or .pi/, including settings, hooks, overlays and agent definitions. Return the structured PASS/BLOCK/ERROR status with consumers and findings via the requested schema. The launcher verifies HEAD and publishes your response; never execute commands or write files.",model:"sonnet"}}')
review_dirs=("$run_dir")
if [ "$round" -eq 2 ]; then review_dirs+=("$prior"); fi
set +e
bash "$clean_claude" claude -p "$(cat "$run_dir/prompt.md")" --output-format json --json-schema "$review_json_schema" \
	--agents "$agent_definition" --agent codex-reviewer --model sonnet --effort high \
	--restricted --strict-mcp-config --disable-slash-commands --no-chrome \
	--add-dir "${review_dirs[@]}" \
	--permission-mode dontAsk --permission-prompts none \
	--tools "Read,Grep,Glob" --allowedTools "Read,Grep,Glob" \
	--disallowedTools "Read(/$worktree/.claude/**),Read(/$worktree/.pi/**)" \
	"${session_args[@]}" < /dev/null > "$run_dir/result.json" 2> "$run_dir/stderr.log"
exit_code=$?
set -e
printf '%s\n' "$exit_code" > "$run_dir/exit-code"
[ "$exit_code" -eq 0 ] || die "Claude review failed; inspect $run_dir/stderr.log"
assert_tip
jq -e --arg session "$session_id" '
	.session_id == $session and .is_error == false and .subtype == "success" and
	((.permission_denials // []) | length) == 0 and
	(.modelUsage | type == "object" and length > 0 and all(.[]; .provider == "firstParty"))
' "$run_dir/result.json" >/dev/null || die "Claude result did not confirm the requested session and provider"
shopt -s nullglob
transcripts=("$claude_config_dir"/projects/*/"$session_id.jsonl")
shopt -u nullglob
[ "${#transcripts[@]}" -eq 1 ] || die "reviewer transcript is unavailable or ambiguous"
model=$(jq -s -er --arg session "$session_id" --arg worktree "$worktree" --rawfile prompt "$run_dir/prompt.md" '
	def user_text:
		if (.message.content | type) == "string" then .message.content
		elif (.message.content | type) == "array" then [.message.content[]? | select(.type == "text") | .text] | join("\n")
		else "" end;
	# A resumed session retains failed attempts; validate only the latest matching request (#3383, #3392).
	([to_entries[] | select(.value | .type == "user" and .sessionId == $session and .cwd == $worktree and
		(user_text == ($prompt | rtrimstr("\n")))) | .key] | last) as $prompt_index |
	[.[($prompt_index + 1):][] | select(.type == "assistant")] as $rows |
	[.[] | select(.type == "agent-setting" and .sessionId == $session)] as $settings |
	select($prompt_index != null and ($rows | length) > 0 and all($rows[];
		.sessionId == $session and (.cwd == $worktree or (.cwd | startswith($worktree + "/"))) and
		.effort == "high" and ((.message.model // "") | test("^claude-sonnet-"))) and
		($settings | length) > 0 and all($settings[]; .agentSetting == "codex-reviewer") and
		# The CLI uses StructuredOutput for --json-schema verdicts; it writes no files (#3392).
		([$rows[].message.content[]? | select(.type == "tool_use" and (.name != "Read" and .name != "Grep" and .name != "Glob" and .name != "StructuredOutput"))] | length) == 0 and
		([$rows[].message.content[]? | select(.type == "tool_use") |
			select((.input.file_path // .input.path // "") | test("(^|/)\\.(claude|pi)(/|$)"))] | length) == 0) |
	$rows[-1].message.model
' "${transcripts[0]}") || die "transcript did not confirm native Sonnet/high, exact prompt, worktree, read-only tools and permitted harness paths"
provenance=$(jq -cn --arg model "$model" --arg session "$session_id" --arg sha "$reviewed_sha" --arg focus "$focus" '{provider:"anthropic",model:$model,session_id:$session,reviewed_sha:$sha,focus:$focus,effort:"high"}')
status=$(publish_verdict "$run_dir/result.json" "$source_verdict" "$run_dir/published-verdict.md" "$provenance")
if [ "$status" != ERROR ]; then
	cp "$run_dir/published-verdict.md" "$run_dir/publish-source.md"
	bash "$script_dir/write-verdict.sh" "$reviewed_sha" "$base_sha" "$focus" "$run_dir/publish-source.md" > "$run_dir/publish.log"
fi
jq -n --arg status "$status" --arg session "$session_id" --arg sha "$reviewed_sha" --arg focus "$focus" --arg verdict "$verdict_file" \
	'{focus:$focus,status:$status,session_id:$session,reviewed_sha:$sha,verdict_file:$verdict}' > "$run_dir/review.json"
cat "$run_dir/review.json"
case "$status" in PASS) exit 0 ;; BLOCK) exit 1 ;; ERROR) exit 2 ;; esac
