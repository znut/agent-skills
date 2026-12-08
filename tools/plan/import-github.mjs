import { execFileSync } from "node:child_process"

const QUERY = `query($owner: String!, $repo: String!, $after: String) {
  rateLimit { cost remaining }
  repository(owner: $owner, name: $repo) {
    issues(states: OPEN, first: 100, after: $after, orderBy: { field: CREATED_AT, direction: ASC }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number title body
        labels(first: 30) { nodes { name } }
        blockedBy(first: 50) { nodes { number repository { nameWithOwner } } }
        closedByPullRequestsReferences(first: 5, includeClosedPrs: false) { nodes { number url } }
        projectItems(first: 10) {
          nodes {
            project { number owner { ... on Organization { login } ... on User { login } } }
            status: fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
            service: fieldValueByName(name: "Service") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
          }
        }
      }
    }
  }
}`

const STATUS = { Backlog: "backlog", Ready: "ready", "In Progress": "active", Done: "done" }

export const slug = (name) =>
	name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "") || null

export function fetchOpenIssues({ owner, repo }, gh = (args) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: process.env })) {
	const nodes = []
	let after = null
	let cost = 0
	let remaining = null
	for (;;) {
		const args = ["api", "graphql", "-f", `query=${QUERY}`, "-f", `owner=${owner}`, "-f", `repo=${repo}`]
		if (after) args.push("-f", `after=${after}`)
		const res = JSON.parse(gh(args))
		if (res.errors) throw new Error(`github issue query failed: ${JSON.stringify(res.errors)}`)
		cost += res.data.rateLimit.cost
		remaining = res.data.rateLimit.remaining
		const page = res.data.repository.issues
		nodes.push(...page.nodes)
		if (!page.pageInfo.hasNextPage) break
		after = page.pageInfo.endCursor
	}
	return { nodes, cost, remaining }
}

export function mapIssue(node, { owner, repo, project }) {
	const nameWithOwner = `${owner}/${repo}`
	const item = project
		? node.projectItems.nodes.find((n) => n.project?.number === project.number && n.project?.owner?.login?.toLowerCase() === project.owner.toLowerCase())
		: null
	const labelLane = node.labels.nodes.map((l) => l.name).find((n) => n.startsWith("lane:"))
	const lane = labelLane ? labelLane.slice(5) : item?.service?.name ? slug(item.service.name) : null
	const pr = node.closedByPullRequestsReferences.nodes[0] ?? null
	let status = STATUS[item?.status?.name] ?? "backlog"
	if (status === "active" && pr) status = "pr_open"
	return {
		id: node.number,
		lane,
		title: node.title,
		status,
		body: node.body || null,
		after_ids: [...new Set(node.blockedBy.nodes.filter((b) => b.repository.nameWithOwner.toLowerCase() === nameWithOwner.toLowerCase()).map((b) => b.number))].sort((a, b) => a - b),
		pr_number: pr?.number ?? null,
		pr_url: pr?.url ?? null,
	}
}
