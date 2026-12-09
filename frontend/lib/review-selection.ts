import {
  unplacedFindingScope,
  type ArchitectureGraph,
  type UnplacedFindingScope,
} from "./architecture";
import { assessmentFor, compareAssessments } from "./assessment";
import type { FindingAssessment, ReportFinding, ReviewReport, Severity } from "./contracts";

export type FindingFilter = "all" | FindingAssessment["action"] | Severity;
export type FindingSort = "priority" | "confidence" | "title";
export type ReviewReader = "technical" | "stakeholder";

export interface ReviewSelectionState {
  reader: ReviewReader;
  filter: FindingFilter;
  query: string;
  sort: FindingSort;
  nodeId?: string | null;
  selectedFindingId?: string | null;
}

function matchesFilter(assessment: FindingAssessment, filter: FindingFilter): boolean {
  return filter === "all" || assessment.action === filter || assessment.severity === filter;
}

function matchesQuery({ record }: ReportFinding, normalizedQuery: string): boolean {
  return `${record.finding} ${record.category} ${record.type}`
    .toLowerCase()
    .includes(normalizedQuery);
}

export function filterAndSortFindings(
  findings: readonly ReportFinding[],
  query: string,
  filter: FindingFilter,
  sort: FindingSort,
): ReportFinding[] {
  const normalizedQuery = query.trim().toLowerCase();
  return findings
    .filter(
      (finding) =>
        matchesFilter(assessmentFor(finding), filter) && matchesQuery(finding, normalizedQuery),
    )
    .sort((left, right) => {
      if (sort === "confidence") return right.record.confidence - left.record.confidence;
      if (sort === "title") return left.record.finding.localeCompare(right.record.finding);
      return compareAssessments(left, right);
    });
}

export interface BannerCounts {
  highRisk: number;
  toReview: number;
  confirmed: number;
  risk: Record<Severity | "unrated", number>;
  action: Record<FindingAssessment["action"], number>;
}

export type PriorityTarget =
  | { kind: "none" }
  | {
      kind: "finding";
      finding: ReportFinding;
      reset: { filter?: "all"; query?: ""; nodeId?: null };
    };

export type FindingPlacement =
  | { kind: "placed"; attachedNodeIds: readonly string[]; contextNodeIds: readonly string[] }
  | { kind: "not-placed"; scope: UnplacedFindingScope | null };

function countBanner(
  findings: readonly ReportFinding[],
  assessments: ReadonlyMap<string, FindingAssessment>,
): BannerCounts {
  const risk = { critical: 0, high: 0, medium: 0, low: 0, unrated: 0 };
  const action = { needed: 0, none: 0, unknown: 0 };
  let toReview = 0;
  let confirmed = 0;
  for (const finding of findings) {
    const assessment = assessments.get(finding.record.finding_id)!;
    const { severity, action: disposition } = assessment;
    risk[severity ?? "unrated"] += 1;
    action[disposition] += 1;
    if (disposition === "unknown" || severity === "medium" || severity === "low") toReview += 1;
    // Confirmation is an evidence property and can overlap either risk bucket.
    // A reported fact or a no-action assessment alone is insufficient.
    if (
      finding.record.type === "deterministic-rule-result" ||
      finding.independent_check === "supported"
    ) {
      confirmed += 1;
    }
  }
  return { highRisk: risk.critical + risk.high, toReview, confirmed, risk, action };
}

function priorityOrder(left: ReportFinding, right: ReportFinding): number {
  const leftId = left.record.finding_id;
  const rightId = right.record.finding_id;
  const difference =
    compareAssessments(left, right) || right.record.confidence - left.record.confidence;
  if (difference || leftId === rightId) return difference;
  return leftId < rightId ? -1 : 1;
}

// Risk, evidence and placement are the same for both readers. The renderer
// decides how to explain a finding. Callers use the ledger for that reader;
// the workspace can still retain session-only deeper results in its own list.
export function selectReview(
  report: Pick<ReviewReport, "review_id" | "findings">,
  graph: ArchitectureGraph | null | undefined,
  state: ReviewSelectionState,
) {
  const byId = new Map<string, ReportFinding>();
  for (const finding of report.findings) {
    const id = finding.record.finding_id;
    if (!byId.has(id)) byId.set(id, finding);
  }
  const findings = [...byId.values()];
  const assessments = new Map(
    findings.map((finding) => [finding.record.finding_id, assessmentFor(finding)]),
  );
  const sameReviewGraph = graph?.review_id && graph.review_id !== report.review_id ? null : graph;
  const findingsByNode = new Map<string, Set<string>>();
  const nodesByFinding = new Map<string, Set<string>>();
  for (const node of sameReviewGraph?.nodes ?? []) {
    const linked = new Set(node.findings.filter((id) => byId.has(id)));
    findingsByNode.set(node.id, linked);
    for (const id of linked) {
      const nodes = nodesByFinding.get(id) ?? new Set<string>();
      nodes.add(node.id);
      nodesByFinding.set(id, nodes);
    }
  }

  const nodeIncludes = (finding: ReportFinding) =>
    state.nodeId == null ||
    findingsByNode.get(state.nodeId)?.has(finding.record.finding_id) === true;
  const visibleFindings = filterAndSortFindings(
    findings.filter(nodeIncludes),
    state.query,
    state.filter,
    state.sort,
  );
  const visibleIds = new Set(visibleFindings.map(({ record }) => record.finding_id));
  const priority = findings
    .filter(({ record }) => {
      const assessment = assessments.get(record.finding_id)!;
      return assessment.action === "needed" && assessment.severity !== null;
    })
    .sort(priorityOrder)[0];
  const priorityTarget: PriorityTarget = priority
    ? {
        kind: "finding",
        finding: priority,
        reset: {
          ...(!matchesFilter(assessmentFor(priority), state.filter) && { filter: "all" }),
          ...(!matchesQuery(priority, state.query.trim().toLowerCase()) && { query: "" }),
          ...(!nodeIncludes(priority) && { nodeId: null }),
        },
      }
    : { kind: "none" };

  const contextByNode = new Map<string, Set<string>>();
  for (const { from, to } of sameReviewGraph?.edges ?? []) {
    if (!findingsByNode.has(from) || !findingsByNode.has(to) || from === to) continue;
    for (const [node, neighbor] of [
      [from, to],
      [to, from],
    ]) {
      const neighbors = contextByNode.get(node) ?? new Set<string>();
      neighbors.add(neighbor);
      contextByNode.set(node, neighbors);
    }
  }
  const placements = new Map<string, FindingPlacement>();
  for (const id of byId.keys()) {
    const attached = nodesByFinding.get(id);
    if (!attached) {
      placements.set(id, {
        kind: "not-placed",
        scope: sameReviewGraph ? unplacedFindingScope(sameReviewGraph, id) : null,
      });
      continue;
    }
    const context = new Set<string>();
    for (const node of attached) {
      for (const neighbor of contextByNode.get(node) ?? []) {
        if (!attached.has(neighbor)) context.add(neighbor);
      }
    }
    placements.set(id, {
      kind: "placed",
      attachedNodeIds: [...attached],
      contextNodeIds: [...context],
    });
  }

  const visibleFindingCountByNode = new Map<string, number>();
  let nodeFindingLinks = 0;
  for (const [node, ids] of findingsByNode) {
    nodeFindingLinks += ids.size;
    visibleFindingCountByNode.set(node, [...ids].filter((id) => visibleIds.has(id)).length);
  }

  return {
    reader: state.reader,
    visibleFindings,
    selectedFinding:
      visibleFindings.find(({ record }) => record.finding_id === state.selectedFindingId) ??
      visibleFindings[0] ??
      null,
    counts: { visible: visibleFindings.length, total: findings.length },
    banner: countBanner(findings, assessments),
    assessmentsByFindingId: assessments as ReadonlyMap<string, FindingAssessment>,
    priorityTarget,
    placements: placements as ReadonlyMap<string, FindingPlacement>,
    map: {
      available: Boolean(sameReviewGraph),
      truncated: sameReviewGraph?.truncated ?? false,
      nodeFindingLinks,
      placed: nodesByFinding.size,
      unplaced: findings.length - nodesByFinding.size,
      total: findings.length,
      visibleFindingCountByNode: visibleFindingCountByNode as ReadonlyMap<string, number>,
    },
  };
}
