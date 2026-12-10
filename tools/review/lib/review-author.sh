review_author_provider() {
	case "$1" in
		gpt | openai | codex) echo codex ;;
		agy | antigravity) echo antigravity ;;
		claude) echo claude ;;
		*) return 1 ;;
	esac
}
