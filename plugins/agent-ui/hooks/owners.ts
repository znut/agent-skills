
export const managerRole = /^pm-[a-z0-9]+-[a-z0-9]+$/

// The config's watch.qa role tests releases and never owns a PR.
export type Owner = { role: string; time: number }
export type Dispatch = { role: string; branch: string; time: number }

export function ownersOf(dispatches: Dispatch[], qa?: string): Map<string, Owner[]> {
	const owners = new Map<string, Owner[]>()
	for (const { role, branch, time } of dispatches) {
		if (!branch || !managerRole.test(role) || role === qa) continue
		if (!owners.has(branch)) owners.set(branch, [])
		owners.get(branch)!.push({ role, time })
	}
	for (const history of owners.values()) history.sort((a, b) => b.time - a.time)
	return owners
}

export function creatorsOf(writes: { role: string; type?: string; target?: string; repo?: string }[], repo: string, qa?: string): Map<string, string> {
	const creators = new Map<string, string>()
	for (const write of writes) {
		const number = /^pr:(\d+)$/.exec(write.target ?? "")?.[1]
		if (write.type !== "create" || !number || !managerRole.test(write.role) || write.role === qa) continue
		if (repo && write.repo && write.repo.toLowerCase() !== repo.toLowerCase()) continue
		creators.set(number, write.role)
	}
	return creators
}

export function prOwner(branch: string, labels: string[], owners: Map<string, Owner[]>, creator?: string, qa?: string): string | undefined {
	const dispatched = owners.get(branch)?.[0]?.role
	if (dispatched) return dispatched
	if (creator) return creator
	for (const label of labels) {
		const role = /^role:(.+)$/.exec(label)?.[1]
		if (role && managerRole.test(role) && role !== qa) return role
	}
	return undefined
}

// pm-<harness>-<lane> watches the label lane:<lane>. The lane `main` watches every PR.
export const roleLane = (role: string) => role.slice(role.lastIndexOf('-') + 1)

export function watchesPr(role: string, labels: string[]): boolean {
  const lane = roleLane(role)
  return lane === 'main' || labels.includes(`lane:${lane}`)
}
