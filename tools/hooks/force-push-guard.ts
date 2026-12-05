const payload = JSON.parse(await Bun.stdin.text())
const text = payload?.tool_input?.command
if (typeof text !== "string") process.exit(0)

const prefixWords = new Set(["!", "{", "}", "if", "then", "elif", "else", "while", "until", "do", "time", "command", "exec", "env", "nohup"])
const gitValueOptions = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix"])
const pushValueOptions = new Set(["--repo", "--push-option", "--receive-pack", "--exec"])

function closeDoubleQuote(source: string, open: number): number {
	let j = open + 1
	while (j < source.length && source[j] !== '"') {
		if (source[j] === "\\") j += 2
		else if (source[j] === "$" && source[j + 1] === "(") j = closeParen(source, j + 1)
		else j++
	}
	return j
}

function closeParen(source: string, open: number): number {
	let depth = 0
	for (let j = open; j < source.length; j++) {
		const c = source[j]
		if (c === "\\") j++
		else if (c === "'") {
			const close = source.indexOf("'", j + 1)
			j = close < 0 ? source.length : close
		} else if (c === '"') j = closeDoubleQuote(source, j)
		else if (c === "(") depth++
		else if (c === ")" && --depth === 0) return j + 1
	}
	return source.length
}

function simpleCommands(source: string): string[][] {
	const commands: string[][] = []
	const heredocs: { end: string; strip: boolean; quoted: boolean }[] = []
	let words: string[] = []
	let word: string | null = null
	let quotedWord = false
	let redirect = false
	let heredoc: "" | "plain" | "strip" = ""
	const endWord = () => {
		if (word === null) return
		if (heredoc) heredocs.push({ end: word, strip: heredoc === "strip", quoted: quotedWord })
		else if (!redirect) words.push(word)
		heredoc = ""
		redirect = false
		quotedWord = false
		word = null
	}
	const endCommand = () => {
		endWord()
		if (words.length) commands.push(words)
		words = []
		redirect = false
		heredoc = ""
	}
	const skipHeredocBodies = (from: number) => {
		let at = from
		const readLine = () => {
			const newline = source.indexOf("\n", at)
			const stop = newline < 0 ? source.length : newline
			const line = source.slice(at, stop)
			at = stop + 1
			return line
		}
		for (const { end, strip, quoted } of heredocs) {
			while (at < source.length) {
				let line = readLine()
				while (!quoted && /(?<!\\)(\\\\)*\\$/.test(line) && at < source.length) line = line.slice(0, -1) + readLine()
				if ((strip ? line.replace(/^\t+/, "") : line) === end) break
			}
		}
		heredocs.length = 0
		return at
	}
	let i = 0
	while (i < source.length) {
		const c = source[i]
		if (c === "\\") {
			if (source[i + 1] !== "\n") word = (word ?? "") + (source[i + 1] ?? "")
			quotedWord = true
			i += 2
		} else if (c === "'") {
			const close = source.indexOf("'", i + 1)
			const stop = close < 0 ? source.length : close
			word = (word ?? "") + source.slice(i + 1, stop)
			quotedWord = true
			i = stop + 1
		} else if (c === '"') {
			const close = closeDoubleQuote(source, i)
			word = (word ?? "") + source.slice(i + 1, close).replace(/\\([$`"\\\n])/g, "$1")
			quotedWord = true
			i = close + 1
		} else if (c === "#" && word === null) {
			const newline = source.indexOf("\n", i)
			i = newline < 0 ? source.length : newline
		} else if (c === "\n") {
			endCommand()
			i = skipHeredocBodies(i + 1)
		} else if (c === " " || c === "\t") {
			endWord()
			i++
		} else if (c === "<" || c === ">" || (c === "&" && source[i + 1] === ">")) {
			if (word !== null && /^\d+$/.test(word)) word = null
			else endWord()
			let j = i
			while (j < source.length && "<>&".includes(source[j])) j++
			const operator = source.slice(i, j)
			if (operator === "<<") {
				const strip = source[j] === "-"
				if (strip) j++
				heredoc = strip ? "strip" : "plain"
			} else redirect = true
			i = j
		} else if (c === "(" && word !== null && /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=$/.test(word)) {
			const close = closeParen(source, i)
			word += source.slice(i, close)
			i = close
		} else if (";&|()`".includes(c)) {
			endCommand()
			i++
		} else {
			word = (word ?? "") + c
			i++
		}
	}
	endCommand()
	return commands
}

function forcesPush(words: string[]): boolean {
	let k = 0
	while (k < words.length && (prefixWords.has(words[k]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[k]))) k++
	if (words[k]?.split("/").pop() !== "git") return false
	k++
	while (k < words.length && words[k].startsWith("-")) k += gitValueOptions.has(words[k]) ? 2 : 1
	if (words[k] !== "push") return false
	let options = true
	let repository = false
	for (let n = k + 1; n < words.length; n++) {
		const arg = words[n]
		if (options && arg === "--") options = false
		else if (options && arg.startsWith("--")) {
			if (arg === "--force") return true
			if (pushValueOptions.has(arg)) n++
		} else if (options && /^-[^-]/.test(arg)) {
			const value = arg.indexOf("o")
			if ((value < 0 ? arg : arg.slice(0, value)).includes("f")) return true
			if (value === arg.length - 1) n++
		} else if (!repository) repository = true
		else if (arg.startsWith("+")) return true
	}
	return false
}

if (simpleCommands(text).some(forcesPush)) {
	console.error("Blind force push refused. To update an owned PR branch after rebasing, use git push --force-with-lease.")
	process.exit(2)
}
