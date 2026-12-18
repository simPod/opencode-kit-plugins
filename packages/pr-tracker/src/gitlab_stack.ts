type GitLabApi = (endpoint: string) => Promise<unknown>

type MergeRequest = {
  project_id: number
  iid: number
  state: string
  source_project_id?: number | null
  source_branch?: string
  target_branch?: string
  detailed_merge_status?: string
}

export type GitLabStack = { position?: number; remaining?: number }

function isMergeRequest(value: unknown): value is MergeRequest {
  return typeof value === "object" && value !== null &&
    "project_id" in value && typeof value.project_id === "number" &&
    Number.isSafeInteger(value.project_id) && value.project_id > 0 &&
    "iid" in value && typeof value.iid === "number" && Number.isSafeInteger(value.iid) && value.iid > 0 &&
    "state" in value && typeof value.state === "string" &&
    (!("source_project_id" in value) || value.source_project_id === null || typeof value.source_project_id === "number") &&
    (!("source_branch" in value) || typeof value.source_branch === "string") &&
    (!("target_branch" in value) || typeof value.target_branch === "string") &&
    (!("detailed_merge_status" in value) || typeof value.detailed_merge_status === "string")
}

function requestKey(mr: MergeRequest) {
  return `${mr.project_id}/merge_requests/${mr.iid}`
}

const MAX_STACK_REQUESTS = 32

export async function gitlabStack(api: GitLabApi, input: unknown): Promise<GitLabStack | undefined> {
  if (!isMergeRequest(input)) return

  const defaultBranches = new Map<number, Promise<unknown>>()
  function projectInfo(project: number) {
    const cached = defaultBranches.get(project)
    if (cached) return cached
    const result = api(`projects/${project}`)
    defaultBranches.set(project, result)
    return result
  }

  async function branchMatches(project: number, field: "source_branch" | "target_branch", branch: string) {
    const endpoint = `projects/${project}/merge_requests?state=opened&per_page=100&${field}=${encodeURIComponent(branch)}`
    const result = await api(endpoint)
    if (!Array.isArray(result) || !result.every(isMergeRequest)) return
    const matches = result.filter(mr =>
      mr[field] === branch && (field === "target_branch" || mr.source_project_id === project),
    )
    if (matches.length === 0 && result.length < 100) return []

    // The default branch is a shared base, even when it is also the source of an MR.
    const info = await projectInfo(project)
    if (typeof info !== "object" || info === null || !("default_branch" in info) ||
      typeof info.default_branch !== "string") return
    if (info.default_branch === branch) return []
    if (result.length < 100) return matches
  }

  const ancestors = new Set<string>()
  const depths = new Map<string, number>()
  const path = new Set<string>()
  let incomplete = false
  let stacked = false

  async function depth(mr: MergeRequest): Promise<number> {
    const key = requestKey(mr)
    const visitedDepth = depths.get(key)
    if (visitedDepth !== undefined) return visitedDepth
    if (path.has(key) || depths.size + path.size >= MAX_STACK_REQUESTS) {
      incomplete = true
      return 0
    }

    path.add(key)
    const [blocks, parents] = await Promise.all([
      api(`projects/${key}/blocks`),
      mr.target_branch ? branchMatches(mr.project_id, "source_branch", mr.target_branch) : [],
    ])
    if (!Array.isArray(blocks) || !parents) incomplete = true
    if (mr.detailed_merge_status === "merge_request_blocked") {
      stacked = true
      if (!Array.isArray(blocks) || blocks.length === 0) incomplete = true
    }

    const prerequisites = new Map<string, MergeRequest>()
    if (parents?.length) {
      stacked = true
      const [parent] = parents
      if (parents.length === 1 && parent) prerequisites.set(requestKey(parent), parent)
      else incomplete = true
    }
    if (Array.isArray(blocks)) {
      for (const block of blocks as unknown[]) {
        if (typeof block !== "object" || block === null || !("blocking_merge_request" in block) ||
          !isMergeRequest(block.blocking_merge_request)) {
          stacked = true
          incomplete = true
          continue
        }
        const prerequisite = block.blocking_merge_request
        if (prerequisite.state === "merged") continue
        stacked = true
        prerequisites.set(requestKey(prerequisite), prerequisite)
      }
    }

    let longest = 0
    for (const [prerequisiteKey, prerequisite] of prerequisites) {
      ancestors.add(prerequisiteKey)
      longest = Math.max(longest, 1 + await depth(prerequisite))
    }
    depths.set(key, longest)
    path.delete(key)
    return longest
  }

  const longest = await depth(input)
  if (!stacked) {
    const [blockees, children] = await Promise.all([
      api(`projects/${requestKey(input)}/blockees`),
      input.source_project_id === input.project_id && input.source_branch
        ? branchMatches(input.project_id, "target_branch", input.source_branch) : [],
    ])
    const hasOpenBlockee = Array.isArray(blockees) && blockees.some((entry: unknown) =>
      typeof entry === "object" && entry !== null && "blocked_merge_request" in entry &&
      isMergeRequest(entry.blocked_merge_request) && entry.blocked_merge_request.state === "opened",
    )
    stacked = hasOpenBlockee || Boolean(children?.length)
  }

  if (!stacked) return
  if (incomplete) return {}
  const remaining = ancestors.size
  return longest === ancestors.size ? { position: longest + 1, remaining } : { remaining }
}
