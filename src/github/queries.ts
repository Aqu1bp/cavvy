// The GraphQL documents src/github reads and changes GitHub with (docs/pull-requests.md, "Data sources and costs"):
// one request per screen. Every query asks for `rateLimit` too, so the window can say when the hour is nearly spent.

const RATE = "rateLimit { remaining resetAt cost }";

const ACTOR = "__typename login ... on User { name } ... on Bot { id }";
const REACTIONS = "reactionGroups { content viewerHasReacted reactors { totalCount } }";
const LABELS = "labels(first: 30) { nodes { name color description } }";
const MILESTONE = "milestone { number title dueOn state }";

// A check run (or a commit status) on the head commit, as src/agent/pr-watch.ts reads them, with what the Checks tab adds.
const CHECK_FIELDS = `__typename
  ... on CheckRun { databaseId name status conclusion detailsUrl startedAt completedAt isRequired(pullRequestNumber: $number)
    checkSuite { databaseId status app { slug name } workflowRun { databaseId event workflow { databaseId name } } } }
  ... on StatusContext { context state targetUrl description createdAt isRequired(pullRequestNumber: $number) }`;

const COMMENT_FIELDS = `id author { ${ACTOR} } body createdAt url lastEditedAt viewerCanUpdate viewerCanDelete ${REACTIONS}`;

const THREAD_FIELDS = `id path line startLine originalLine originalStartLine diffSide startDiffSide isResolved isOutdated subjectType
  resolvedBy { login } viewerCanResolve viewerCanUnresolve viewerCanReply
  comments(first: 50) { totalCount nodes { ${COMMENT_FIELDS} state diffHunk pullRequestReview { id } } }`;

/** What happened, oldest first; review threads are read on their own. */
const TIMELINE_TYPES =
    "[ISSUE_COMMENT, PULL_REQUEST_REVIEW, PULL_REQUEST_COMMIT, HEAD_REF_FORCE_PUSHED_EVENT, MERGED_EVENT, CLOSED_EVENT, REOPENED_EVENT, READY_FOR_REVIEW_EVENT, CONVERT_TO_DRAFT_EVENT, REVIEW_REQUESTED_EVENT, REVIEW_REQUEST_REMOVED_EVENT, BASE_REF_CHANGED_EVENT, HEAD_REF_DELETED_EVENT, LABELED_EVENT, UNLABELED_EVENT, ASSIGNED_EVENT, UNASSIGNED_EVENT, CROSS_REFERENCED_EVENT, AUTO_MERGE_ENABLED_EVENT, AUTO_MERGE_DISABLED_EVENT, RENAMED_TITLE_EVENT, MILESTONED_EVENT, DEMILESTONED_EVENT, LOCKED_EVENT, UNLOCKED_EVENT]";
const ISSUE_TIMELINE_TYPES =
    "[ISSUE_COMMENT, CLOSED_EVENT, REOPENED_EVENT, LABELED_EVENT, UNLABELED_EVENT, ASSIGNED_EVENT, UNASSIGNED_EVENT, CROSS_REFERENCED_EVENT, RENAMED_TITLE_EVENT, MILESTONED_EVENT, DEMILESTONED_EVENT, LOCKED_EVENT, UNLOCKED_EVENT, MARKED_AS_DUPLICATE_EVENT, CONNECTED_EVENT]";

const REQUESTED = "requestedReviewer { __typename ... on User { login } ... on Bot { login } ... on Mannequin { login } ... on Team { slug organization { login } } }";

/** Items both timelines have. */
const SHARED_ITEMS = `  ... on IssueComment { ${COMMENT_FIELDS} }
  ... on ClosedEvent { actor { login } createdAt }
  ... on ReopenedEvent { actor { login } createdAt }
  ... on LabeledEvent { actor { login } createdAt label { name } }
  ... on UnlabeledEvent { actor { login } createdAt label { name } }
  ... on AssignedEvent { actor { login } createdAt assignee { ... on User { login } ... on Bot { login } } }
  ... on UnassignedEvent { actor { login } createdAt assignee { ... on User { login } ... on Bot { login } } }
  ... on CrossReferencedEvent { actor { login } createdAt source { __typename ... on PullRequest { number title state isDraft url repository { nameWithOwner } } ... on Issue { number repository { nameWithOwner } } } }
  ... on RenamedTitleEvent { actor { login } createdAt currentTitle }
  ... on MilestonedEvent { actor { login } createdAt milestoneTitle }
  ... on DemilestonedEvent { actor { login } createdAt milestoneTitle }
  ... on LockedEvent { actor { login } createdAt }
  ... on UnlockedEvent { actor { login } createdAt }`;

const TIMELINE_ITEM = `__typename
  ${SHARED_ITEMS}
  ... on PullRequestReview { id author { login } state body submittedAt createdAt url viewerCanUpdate }
  ... on PullRequestCommit { commit { oid messageHeadline committedDate author { name user { login } } } }
  ... on HeadRefForcePushedEvent { actor { login } createdAt beforeCommit { oid } afterCommit { oid } }
  ... on MergedEvent { actor { login } createdAt mergeRefName }
  ... on ReadyForReviewEvent { actor { login } createdAt }
  ... on ConvertToDraftEvent { actor { login } createdAt }
  ... on ReviewRequestedEvent { actor { login } createdAt ${REQUESTED} }
  ... on ReviewRequestRemovedEvent { actor { login } createdAt ${REQUESTED} }
  ... on BaseRefChangedEvent { actor { login } createdAt currentRefName }
  ... on HeadRefDeletedEvent { actor { login } createdAt headRefName }
  ... on AutoMergeEnabledEvent { actor { login } createdAt }
  ... on AutoMergeDisabledEvent { actor { login } createdAt }`;

const ISSUE_TIMELINE_ITEM = `__typename
  ${SHARED_ITEMS}
  ... on MarkedAsDuplicateEvent { actor { login } createdAt canonical { ... on Issue { number } ... on PullRequest { number } } }
  ... on ConnectedEvent { actor { login } createdAt subject { ... on PullRequest { number } ... on Issue { number } } }`;

/**
 * What the base branch asks of a pull request: its protection (read by those who may), the viewer's own rule, and
 * its rulesets: the checks that must report and how many approvals.
 */
const BASE_RULES = `branchProtectionRule { requiredStatusCheckContexts requiredApprovingReviewCount }
  refUpdateRule { requiredStatusCheckContexts requiredApprovingReviewCount }
  rules(first: 50) { nodes { type parameters { ... on RequiredStatusChecksParameters { requiredStatusChecks { context } } ... on PullRequestParameters { requiredApprovingReviewCount } } } }`;

const STACK_PR = "number title state isDraft headRefName baseRefName";

/** The repositories the folder's remotes point at: each as `r<i>`. */
export function contextQuery(count: number): string {
    const repos = Array.from(
        { length: count },
        (_, i) =>
            `r${i}: repository(owner: $o${i}, name: $n${i}) { nameWithOwner isFork parent { nameWithOwner } isPrivate isArchived hasIssuesEnabled viewerPermission defaultBranchRef { name } }`,
    );
    const vars = Array.from({ length: count }, (_, i) => `$o${i}: String!, $n${i}: String!`).join(", ");
    return `query(${vars}) { viewer { login } ${RATE} ${repos.join("\n")} }`;
}

/** The open pull request whose head is `branch`, for GitHubApi.prForBranch. */
export const PR_FOR_BRANCH = `query($owner: String!, $name: String!, $branch: String!) {
  ${RATE}
  repository(owner: $owner, name: $name) { pullRequests(headRefName: $branch, states: OPEN, first: 20) { nodes { number headRepository { nameWithOwner } } } }
}`;

const PR_ROW = `... on PullRequest {
  number title url state isDraft author { login } headRefName baseRefName isCrossRepository createdAt updatedAt
  additions deletions changedFiles totalCommentsCount reviewDecision isInMergeQueue
  ${LABELS} autoMergeRequest { enabledAt }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
  stackEntry { position stack { size } }
}`;

/** A page of search results (pull requests). `want` is the viewer's review-requested search, to mark rows. */
export const PR_LIST = `query($q: String!, $first: Int!, $after: String, $want: String!, $wantFirst: Int!) {
  ${RATE}
  search(type: ISSUE, query: $q, first: $first, after: $after) { issueCount pageInfo { hasNextPage endCursor } nodes { ${PR_ROW} } }
  want: search(type: ISSUE, query: $want, first: $wantFirst) { nodes { ... on PullRequest { number } } }
}`;

/** A view's count only. */
export const COUNT = `query($q: String!) { ${RATE} search(type: ISSUE, query: $q, first: 0) { issueCount } }`;

const ISSUE_ROW = `... on Issue {
  number title url state stateReason author { login } createdAt updatedAt
  ${LABELS} assignees(first: 10) { nodes { login } } comments { totalCount }
  closedByPullRequestsReferences(first: 0) { totalCount }
}`;

export const ISSUE_LIST = `query($q: String!, $first: Int!, $after: String) {
  ${RATE}
  search(type: ISSUE, query: $q, first: $first, after: $after) { issueCount pageInfo { hasNextPage endCursor } nodes { ${ISSUE_ROW} } }
}`;

/**
 * Everything a pull request's screen needs but the diff: the conversation, threads, checks, reviewers, the merge
 * box. Past the first page of timeline items, threads or checks, PR_TIMELINE_PAGE and friends read on.
 */
export const PR_DETAIL = `query($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  ${RATE}
  repository(owner: $owner, name: $name) {
    viewerPermission isArchived defaultBranchRef { name }
    mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed autoMergeAllowed deleteBranchOnMerge allowUpdateBranch viewerDefaultMergeMethod
    pullRequest(number: $number) {
      id number url title body state isDraft locked createdAt updatedAt mergedAt closedAt
      author { login } mergedBy { login }
      headRefName headRefOid isCrossRepository maintainerCanModify headRef { id } headRepository { nameWithOwner }
      baseRefName baseRefOid
      baseRef { ${BASE_RULES} }
      additions deletions changedFiles commits { totalCount }
      ${LABELS} assignees(first: 20) { nodes { login name } } ${MILESTONE} ${REACTIONS}
      closingIssuesReferences(first: 20) { nodes { number title state url } }
      reviewDecision
      reviewRequests(first: 50) { nodes { asCodeOwner ${REQUESTED} } }
      latestReviews(first: 50) { nodes { author { __typename login } state submittedAt } }
      latestOpinionatedReviews(first: 50) { nodes { author { __typename login } state submittedAt } }
      viewerDidAuthor viewerCanUpdate viewerCannotUpdateReasons viewerCanMergeAsAdmin viewerCanEnableAutoMerge viewerCanDisableAutoMerge
      viewerCanUpdateBranch viewerCanDeleteHeadRef viewerCanReact
      viewerLatestReview { state commit { oid } }
      mergeStateStatus mergeable
      mergeHeadline: viewerMergeHeadlineText(mergeType: MERGE) mergeBody: viewerMergeBodyText(mergeType: MERGE)
      squashHeadline: viewerMergeHeadlineText(mergeType: SQUASH) squashBody: viewerMergeBodyText(mergeType: SQUASH)
      autoMergeRequest { mergeMethod enabledAt enabledBy { login } }
      isInMergeQueue isMergeQueueEnabled mergeQueueEntry { position state }
      stack { baseRefName size entries(first: 10) { nodes { position pullRequest { ${STACK_PR} } } } }
      pending: reviews(states: [PENDING], first: 1) { nodes { id createdAt commit { oid } comments { totalCount } author { login } } }
      commits_: commits(last: 1) { nodes { commit { oid statusCheckRollup { state contexts(first: 100) { pageInfo { hasNextPage endCursor } nodes { ${CHECK_FIELDS} } } } } } }
      timelineItems(last: 100, itemTypes: ${TIMELINE_TYPES}) { pageInfo { hasPreviousPage startCursor } nodes { ${TIMELINE_ITEM} } }
      reviewThreads(first: 100) { pageInfo { hasNextPage endCursor } nodes { ${THREAD_FIELDS} } }
    }
  }
}`;

/**
 * The open pull requests' branches, for a stack worked out from branches (GitHub doesn't know it as one), and the
 * latest merged ones': a stack's bottom merged with its branch kept is still the base of the next.
 */
export const OPEN_BRANCHES = `query($owner: String!, $name: String!) {
  ${RATE}
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 100, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { ${STACK_PR} isCrossRepository } }
    merged: pullRequests(states: MERGED, first: 30, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { ${STACK_PR} isCrossRepository } }
  }
}`;

export const PR_TIMELINE_PAGE = `query($owner: String!, $name: String!, $number: Int!, $before: String!) {
  ${RATE}
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    timelineItems(last: 100, before: $before, itemTypes: ${TIMELINE_TYPES}) { pageInfo { hasPreviousPage startCursor } nodes { ${TIMELINE_ITEM} } }
  } }
}`;

export const PR_THREADS_PAGE = `query($owner: String!, $name: String!, $number: Int!, $after: String!) {
  ${RATE}
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    reviewThreads(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${THREAD_FIELDS} } }
  } }
}`;

export const PR_CHECKS_PAGE = `query($owner: String!, $name: String!, $number: Int!, $after: String!) {
  ${RATE}
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    commits_: commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${CHECK_FIELDS} } } } } } }
  } }
}`;

/** The light read while a pull request is on screen: has anything changed? */
export const PR_PROBE = `query($owner: String!, $name: String!, $number: Int!) {
  ${RATE}
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    updatedAt headRefOid state mergeStateStatus
    commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 0) { checkRunCountsByState { state count } statusContextCountsByState { state count } } } } } }
    comments { totalCount } reviewThreads { totalCount } reviews { totalCount }
  } }
}`;

/** The head and base now: GitHub's copy of a diff is of these, whatever was asked. */
export const PR_HEAD = `query($owner: String!, $name: String!, $number: Int!) {
  ${RATE}
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { headRefOid baseRefOid } }
}`;

export const PR_COMMITS = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  ${RATE}
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    commits(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { commit { oid messageHeadline committedDate author { name user { login } } } } }
  } }
}`;

/** Changed files with the viewer's viewed state, 100 a page. */
export const PR_FILES = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  ${RATE}
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    headRefOid baseRefOid changedFiles
    files(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { path additions deletions changeType viewerViewedState } }
  } }
}`;

export const ISSUE_DETAIL = `query($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  ${RATE}
  repository(owner: $owner, name: $name) {
    viewerPermission isArchived hasIssuesEnabled
    issue(number: $number) {
      id number url title body state stateReason locked createdAt updatedAt closedAt
      author { login }
      ${LABELS} assignees(first: 20) { nodes { login name } } ${MILESTONE} ${REACTIONS}
      duplicateOf { number title state url }
      closedByPullRequestsReferences(first: 20, includeClosedPrs: true) { nodes { number title state isDraft url } }
      viewerCanUpdate viewerCannotUpdateReasons viewerCanClose viewerCanReopen viewerCanLabel viewerCanAssign viewerCanSetMilestone viewerCanReact
      timelineItems(last: 100, itemTypes: ${ISSUE_TIMELINE_TYPES}) { pageInfo { hasPreviousPage startCursor } nodes { ${ISSUE_TIMELINE_ITEM} } }
    }
  }
}`;

export const ISSUE_TIMELINE_PAGE = `query($owner: String!, $name: String!, $number: Int!, $before: String!) {
  ${RATE}
  repository(owner: $owner, name: $name) { issue(number: $number) {
    timelineItems(last: 100, before: $before, itemTypes: ${ISSUE_TIMELINE_TYPES}) { pageInfo { hasPreviousPage startCursor } nodes { ${ISSUE_TIMELINE_ITEM} } }
  } }
}`;

/** Open pull requests based on a branch: moved onto the merged one's base before that branch is deleted. */
export const BASED_ON = `query($owner: String!, $name: String!, $branch: String!) {
  ${RATE}
  repository(owner: $owner, name: $name) { pullRequests(baseRefName: $branch, states: OPEN, first: 100) { nodes { id number } } }
}`;

/** Ids the mutations need: the repository's, and labels', users' and a milestone's by name. */
export const REPO_ID = `query($owner: String!, $name: String!) { ${RATE} repository(owner: $owner, name: $name) { id hasIssuesEnabled } }`;

export function idsQuery(labels: string[], users: string[]): string {
    const l = labels.map((_, i) => `l${i}: label(name: $l${i}) { id name }`).join(" ");
    const u = users.map((_, i) => `u${i}: user(login: $u${i}) { id login }`).join(" ");
    const vars = [...labels.map((_, i) => `$l${i}: String!`), ...users.map((_, i) => `$u${i}: String!`), "$owner: String!", "$name: String!"].join(", ");
    return `query(${vars}) { ${RATE} ${u} repository(owner: $owner, name: $name) { id ${l} } }`;
}

export const LABELS_QUERY = `query($owner: String!, $name: String!, $q: String) {
  ${RATE}
  repository(owner: $owner, name: $name) { labels(first: 100, query: $q, orderBy: { field: NAME, direction: ASC }) { nodes { name color description } } }
}`;

export const MILESTONES_QUERY = `query($owner: String!, $name: String!) {
  ${RATE}
  repository(owner: $owner, name: $name) { milestones(first: 100, states: [OPEN], orderBy: { field: DUE_DATE, direction: ASC }) { nodes { number title dueOn state } } }
}`;

export const ASSIGNEE_CANDIDATES = `query($owner: String!, $name: String!, $q: String) {
  ${RATE}
  repository(owner: $owner, name: $name) { assignableUsers(first: 30, query: $q) { nodes { login name } } }
}`;

/** People and teams for a review request: GitHub's suggestions first, then those who may be asked. */
export const REVIEWER_CANDIDATES = `query($owner: String!, $name: String!, $number: Int!, $q: String) {
  ${RATE}
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) { author { login } suggestedReviewerActors(first: 10, query: $q) { nodes { reviewer { __typename login ... on User { name } } } } }
    assignableUsers(first: 30, query: $q) { nodes { login name } }
  }
}`;

export const REVIEWER_CANDIDATES_NO_PR = `query($owner: String!, $name: String!, $q: String) {
  ${RATE}
  repository(owner: $owner, name: $name) { assignableUsers(first: 30, query: $q) { nodes { login name } } }
}`;

/** An organization's teams, for reviewer search: refused when the sign-in can't read them, and the search offers people only. */
export const TEAMS = `query($org: String!, $q: String) {
  ${RATE}
  organization(login: $org) { teams(first: 20, query: $q) { nodes { slug name } } }
}`;

export const ISSUE_TEMPLATES = `query($owner: String!, $name: String!) {
  ${RATE}
  repository(owner: $owner, name: $name) { isBlankIssuesEnabled issueTemplates { name about title body filename labels(first: 20) { nodes { name } } assignees(first: 10) { nodes { login } } } }
}`;

/** The node ids of a pull request and of the viewer's pending review on it, for the mutations. */
export const PR_IDS = `query($owner: String!, $name: String!, $number: Int!) {
  ${RATE}
  repository(owner: $owner, name: $name) { deleteBranchOnMerge pullRequest(number: $number) {
    id headRefOid headRefName headRef { id } baseRefName isCrossRepository
    pending: reviews(states: [PENDING], first: 1) { nodes { id commit { oid } } }
  } }
}`;

export const ISSUE_ID = `query($owner: String!, $name: String!, $number: Int!) {
  ${RATE}
  repository(owner: $owner, name: $name) { issue(number: $number) { id } }
}`;

/** One mutation, run with its variables (`input` as a JSON object). */
export const MUTATION = (name: string, input: string, select = "clientMutationId") => `mutation($input: ${input}!) { ${name}(input: $input) { ${select} } }`;
