import type { Reference } from "./reference"
import { existsSync } from "node:fs"
import { gitlabStack, type GitLabStack } from "./gitlab_stack"

type Check = { status?: string; conclusion?: string }
export type Pr = {
  provider?: "github" | "gitlab"
  number: number
  url: string
  state: string
  title: string
  isDraft: boolean
  isApproved?: boolean
  hasConflicts?: boolean
  openThreads?: number
  stack?: GitLabStack
  mergedAt?: string
  statusCheckRollup: Check[]
}

async function run(cwd: string, ...command: string[]): Promise<unknown> {
  try {
    const proc = Bun.spawn(command, {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      env: { ...process.env, GLAB_NO_PROMPT: "1" },
    })
    const stdout = await proc.stdout.text()
    if ((await proc.exited) !== 0) return undefined
    return JSON.parse(stdout)
  } catch {
    // Missing CLIs, expired authentication, and invalid responses must not break the sidebar.
    return undefined
  }
}

export function mrReference(value: string): Reference | undefined {
  try {
    const url = new URL(value)
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return undefined
    const path = url.pathname.match(/^\/(.+)\/-\/merge_requests\/(\d+)\/?$/)
    return path ? { provider: "gitlab", value: path[2], repository: `${url.origin}/${path[1]}` } : undefined
  } catch {
    return undefined
  }
}

export function canonicalRequestUrl(value: string): string | undefined {
  try {
    const url = new URL(value)
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return undefined

    if (url.hostname === "github.com") {
      if (url.protocol !== "https:" || url.port) return undefined
      const match = url.pathname.match(/^\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/)
      const number = match ? Number(match[3]) : NaN
      if (!match || !Number.isSafeInteger(number) || number < 1) return undefined
      return `https://github.com/${match[1]}/${match[2]}/pull/${number}`
    }

    const reference = mrReference(value)
    if (!reference) return undefined
    const iid = Number(reference.value)
    if (!Number.isSafeInteger(iid) || iid < 1) return undefined
    return `${reference.repository}/-/merge_requests/${iid}`
  } catch {
    return undefined
  }
}

const GITHUB_REVIEW_THREADS = `
  query($id: ID!, $endCursor: String) {
    node(id: $id) {
      ... on PullRequest {
        reviewThreads(first: 100, after: $endCursor) {
          nodes { isResolved }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }
`

async function githubOpenThreads(cwd: string, id: string): Promise<number | undefined> {
  const pages = await run(cwd, "gh", "api", "graphql", "--hostname", "github.com", "--paginate", "--slurp",
    "-f", `query=${GITHUB_REVIEW_THREADS}`, "-f", `id=${id}`)
  if (!Array.isArray(pages) || pages.length === 0) return undefined

  let open = 0
  for (const page of pages as ({ data?: { node?: { reviewThreads?: { nodes?: unknown } } } } | null)[]) {
    const nodes = page?.data?.node?.reviewThreads?.nodes
    if (!Array.isArray(nodes)) return undefined
    for (const thread of nodes as unknown[]) {
      if (typeof thread !== "object" || thread === null ||
        !("isResolved" in thread) || typeof thread.isResolved !== "boolean") return undefined
      if (!thread.isResolved) open++
    }
  }
  return open
}

async function github(directory: string, reference?: Reference): Promise<Pr | undefined> {
  const cwd = reference?.value?.startsWith("https://") && !existsSync(directory) ? process.cwd() : directory
  const parsed = await run(
    cwd,
    "gh",
    "pr",
    "view",
    ...(reference?.value ? [reference.value] : []),
    "--json",
    "number,url,state,title,isDraft,mergedAt,statusCheckRollup,mergeable,id",
  )
  if (typeof parsed !== "object" || parsed === null) return undefined
  if (!("number" in parsed) || typeof parsed.number !== "number" || !("url" in parsed) || typeof parsed.url !== "string")
    return undefined
  const { id, ...request } = parsed as Pr & { id?: unknown }
  return {
    ...request,
    hasConflicts: "mergeable" in parsed && parsed.mergeable === "CONFLICTING",
    openThreads: request.state === "OPEN" && request.url.startsWith("https://github.com/") && typeof id === "string"
      ? await githubOpenThreads(cwd, id) : undefined,
  }
}

async function gitlabApproved(directory: string, repository: string, iid: number): Promise<boolean | undefined> {
  const { host, pathname } = new URL(repository)
  const project = pathname.slice(1).replaceAll("/", "%2F")
  const approvals = await run(directory, "glab", "api", "--hostname", host,
    `projects/${project}/merge_requests/${iid}/approvals`)
  if (typeof approvals !== "object" || approvals === null ||
    !("approved" in approvals) || typeof approvals.approved !== "boolean") return undefined
  // GitLab EE can report approved with no votes when no approval rules apply.
  return approvals.approved &&
    "approved_by" in approvals && Array.isArray(approvals.approved_by) && approvals.approved_by.length > 0
}

const DISCUSSIONS_PER_PAGE = 100
const DISCUSSION_MAX_PAGES = 10

async function gitlabOpenThreads(directory: string, repository: string, iid: number): Promise<number | undefined> {
  const { host, pathname } = new URL(repository)
  const project = pathname.slice(1).replaceAll("/", "%2F")
  let open = 0
  for (let page = 1; page <= DISCUSSION_MAX_PAGES; page++) {
    const discussions = await run(directory, "glab", "api", "--hostname", host,
      `projects/${project}/merge_requests/${iid}/discussions?per_page=${DISCUSSIONS_PER_PAGE}&page=${page}`)
    if (!Array.isArray(discussions)) return undefined
    for (const discussion of discussions as unknown[]) {
      if (
        typeof discussion !== "object" || discussion === null ||
        ("individual_note" in discussion && discussion.individual_note === true) ||
        ("resolvable" in discussion && discussion.resolvable === false) ||
        ("resolved" in discussion && discussion.resolved === true) ||
        !("notes" in discussion) || !Array.isArray(discussion.notes)
      ) continue
      // The Discussions API can report resolution only on the notes.
      const hasUnresolvedNote = discussion.notes.some(
        (note: unknown) =>
          typeof note === "object" && note !== null &&
          "system" in note && note.system === false &&
          "resolvable" in note && note.resolvable === true &&
          "resolved" in note && note.resolved === false,
      )
      if (hasUnresolvedNote) open++
    }
    if (discussions.length < DISCUSSIONS_PER_PAGE) return open
  }
  return undefined
}

async function gitlab(directory: string, reference?: Reference): Promise<Pr | undefined> {
  const cwd =
    reference?.value && reference.repository && /^https?:\/\//.test(reference.repository) && !existsSync(directory)
      ? process.cwd() : directory
  const parsed = await run(
    cwd,
    "glab",
    "mr",
    "view",
    ...(reference?.value ? [reference.value] : []),
    ...(reference?.repository ? ["--repo", reference.repository] : []),
    "--output",
    "json",
  )
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined
  if (
    !("iid" in parsed) || typeof parsed.iid !== "number" ||
    !("web_url" in parsed) || typeof parsed.web_url !== "string" ||
    !("title" in parsed) || typeof parsed.title !== "string" ||
    !("state" in parsed) || typeof parsed.state !== "string"
  )
    return undefined
  const repository = mrReference(parsed.web_url)?.repository
  if (!repository) return undefined
  const pipeline = ("head_pipeline" in parsed ? parsed.head_pipeline : undefined)
    ?? ("pipeline" in parsed ? parsed.pipeline : undefined)
  const status = typeof pipeline === "object" && pipeline !== null && "status" in pipeline ? pipeline.status : undefined
  const check: Check | undefined = typeof status !== "string" ? undefined
    : status === "success" ? { status: "COMPLETED", conclusion: "SUCCESS" }
    : status === "failed" ? { status: "COMPLETED", conclusion: "FAILURE" }
    : status === "canceled" ? { status: "COMPLETED", conclusion: "CANCELLED" }
    : status === "skipped" ? { status: "COMPLETED", conclusion: "SKIPPED" }
    : { status: "IN_PROGRESS" }
  const { host } = new URL(repository)
  const [isApproved, openThreads, stack] = parsed.state === "opened" ? await Promise.all([
    gitlabApproved(cwd, repository, parsed.iid),
    gitlabOpenThreads(cwd, repository, parsed.iid),
    gitlabStack(endpoint => run(cwd, "glab", "api", "--hostname", host, endpoint), parsed),
  ]) : []
  return {
    provider: "gitlab",
    number: parsed.iid,
    url: parsed.web_url,
    title: parsed.title,
    state: parsed.state === "opened" ? "OPEN" : parsed.state.toUpperCase(),
    isDraft: ("draft" in parsed && parsed.draft === true) || ("work_in_progress" in parsed && parsed.work_in_progress === true),
    isApproved,
    openThreads,
    stack,
    hasConflicts: ("has_conflicts" in parsed && parsed.has_conflicts === true) ||
      ("detailed_merge_status" in parsed && parsed.detailed_merge_status === "conflict"),
    statusCheckRollup: check ? [check] : [],
  }
}

export async function fetchPr(directory: string, reference?: string | Reference): Promise<Pr | undefined> {
  if (typeof reference === "string") {
    const mr = mrReference(reference)
    if (mr) return gitlab(directory, mr)
    return github(directory, { provider: "github", value: reference })
  }
  if (reference?.provider === "gitlab") {
    const mr = reference.value ? mrReference(reference.value) : undefined
    return gitlab(directory, mr ?? reference)
  }
  if (reference) return github(directory, reference)
  return (await github(directory)) ?? (await gitlab(directory))
}
