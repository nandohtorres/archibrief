import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  isArchitectureGraph,
  type ArchitectureGraph,
  type ArchitectureNode,
} from "../../frontend/lib/architecture";
import {
  readStakeholderView,
  withStakeholderView,
  type ReportFinding,
  type ReviewReport,
  type Severity,
} from "../../frontend/lib/contracts";
import { fixtureReport } from "../../frontend/lib/fixtures";
import {
  selectReview,
  type ReviewSelectionState,
} from "../../frontend/lib/review-selection";

const defaults: ReviewSelectionState = {
  reader: "technical",
  filter: "all",
  query: "",
  sort: "priority",
};

function demoJson(file: string): unknown {
  return JSON.parse(
    readFileSync(join(__dirname, "../../frontend/public/demos", file), "utf8"),
  );
}

const bankPriority = "d4831d89-2615-442e-bf98-81d30627e116";

const demos = [
  {
    id: "breach-pattern",
    banner: [7, 4, 6],
    actions: [11, 1, 0],
    map: [15, 11, 1, 12],
    priority: bankPriority,
  },
  {
    id: "medicare-platform",
    banner: [3, 3, 2],
    actions: [6, 3, 0],
    map: [10, 7, 2, 9],
    priority: "4c93e0fb-6304-4d22-9aa0-966623888c6d",
  },
  {
    id: "fec-database",
    banner: [7, 4, 6],
    actions: [11, 3, 0],
    map: [24, 12, 2, 14],
    priority: "5b7be8d8-05f5-46f4-b216-41d31f80b57e",
  },
];

describe("saved demo selection", () => {
  for (const demo of demos) {
    it(`derives the banner, first action and map placement for ${demo.id}`, () => {
      const saved = demoJson(`reports/${demo.id}.json`) as ReviewReport;
      const view = readStakeholderView(demoJson(`stakeholder/${demo.id}.json`));
      const graph = demoJson(`architecture/${demo.id}.json`);
      if (!view || !isArchitectureGraph(graph))
        throw new Error("Invalid demo data");
      const report = withStakeholderView(saved, view);
      const result = selectReview(report, graph, defaults);

      const { highRisk, toReview, confirmed, action } = result.banner;
      expect([highRisk, toReview, confirmed]).toEqual(demo.banner);
      expect([action.needed, action.none, action.unknown]).toEqual(
        demo.actions,
      );
      const {
        nodeFindingLinks,
        placed,
        unplaced,
        total,
        visibleFindingCountByNode,
      } = result.map;
      expect([nodeFindingLinks, placed, unplaced, total]).toEqual(demo.map);
      expect(result.counts).toEqual({ total, visible: total });
      for (const node of graph.nodes) {
        expect(visibleFindingCountByNode.get(node.id)).toBe(
          node.findings.length,
        );
      }
      expect(result.priorityTarget).toMatchObject({
        kind: "finding",
        finding: { record: { finding_id: demo.priority } },
        reset: {},
      });
      expect(
        selectReview(report, graph, { ...defaults, reader: "stakeholder" }),
      ).toEqual({
        ...result,
        reader: "stakeholder",
      });
      if (demo.id === "breach-pattern") {
        expect(result.placements.get(bankPriority)).toEqual({
          kind: "placed",
          attachedNodeIds: ["aws_instance.ec2-vulnerable-proxy-server"],
          contextNodeIds: expect.arrayContaining([
            "aws_key_pair.cg-ec2-key-pair",
            "aws_security_group.cg-ec2-http-security-group",
            "aws_security_group.cg-ec2-ssh-security-group",
            "aws_subnet.cg-public-subnet-1",
          ]),
        });
      }
      if (demo.id === "medicare-platform") {
        expect(result.placements.get(demo.priority)).toMatchObject({
          kind: "not-placed",
        });
      }
      if (demo.id === "fec-database") {
        expect(result.placements.get(demo.priority)).toMatchObject({
          kind: "placed",
          attachedNodeIds: ["aws_security_group.rds"],
        });
      }
    });
  }
});

function finding(
  id: string,
  severity: Severity | null,
  confidence = 0.8,
): ReportFinding {
  const base = fixtureReport.findings[0];
  return {
    ...base,
    record: {
      ...base.record,
      finding_id: id,
      finding: id,
      type: "fact",
      confidence,
    },
    assessment: {
      version: 1,
      action: severity ? "needed" : "none",
      severity,
      source: "reviewer",
    },
  };
}

function reportWith(...findings: ReportFinding[]): ReviewReport {
  return { ...fixtureReport, findings };
}

function resource(id: string, ...findings: string[]): ArchitectureNode {
  return {
    id,
    name: id,
    label: "instance",
    type: "aws_instance",
    lane: "compute",
    details: [],
    findings,
  };
}

function graphWith(...nodes: ArchitectureNode[]): ArchitectureGraph {
  return {
    version: 1,
    lanes: ["compute"],
    nodes,
    edges: [],
    account_findings: [],
    truncated: false,
  };
}

describe("review selection and placement", () => {
  it("chooses highest assessed risk, then confidence, then ID regardless of list sort or order", () => {
    const target = finding("a-critical", "critical");
    const other = [
      finding("high-confidence-but-lower-risk", "high", 1),
      finding("b-critical", "critical"),
      finding("weaker-critical", "critical", 0.7),
    ];
    for (const entries of [
      [target, ...other],
      [...other, target],
    ]) {
      const result = selectReview(reportWith(...entries), null, {
        ...defaults,
        sort: "confidence",
      });
      expect(result.visibleFindings[0]).toBe(other[0]);
      expect(result.priorityTarget).toEqual({
        kind: "finding",
        finding: target,
        reset: {},
      });
      expect(result.placements.get(target.record.finding_id)).toEqual({
        kind: "not-placed",
        scope: null,
      });
      expect(result.map).toMatchObject({
        available: false,
        unplaced: 4,
        placed: 0,
        total: 4,
      });
    }
  });

  it("keeps risk, action and confirmed evidence distinct without interpreting legacy priorities", () => {
    const high = finding("high", "critical");
    const supported = { ...high, independent_check: "supported" as const };
    const none = finding("no action", null);
    const unknown = {
      ...finding("old", null, 1),
      assessment: undefined,
      presentation: { priority: "high" as const, short_label: "High risk" },
    };
    const result = selectReview(
      reportWith(supported, none, unknown),
      undefined,
      defaults,
    );
    expect(result.banner).toEqual({
      highRisk: 1,
      toReview: 1,
      confirmed: 1,
      risk: { critical: 1, high: 0, medium: 0, low: 0, unrated: 2 },
      action: { needed: 1, none: 1, unknown: 1 },
    });
    expect(result.assessmentsByFindingId.get("no action")).toMatchObject({
      severity: null,
      action: "none",
    });
    expect(result.assessmentsByFindingId.get("old")).toMatchObject({
      severity: null,
      action: "unknown",
    });
    expect(
      selectReview(reportWith(none, unknown), null, defaults).priorityTarget,
    ).toEqual({ kind: "none" });
  });

  it("clears only the blockers to a hidden priority target and keeps banner and map totals stable", () => {
    const target = finding("first", "critical");
    const second = finding("second", "medium");
    const report = reportWith(target, second);
    const graph = graphWith(
      resource("a", "first"),
      resource("b", "second"),
      resource("c", "second"),
    );
    const state: ReviewSelectionState = {
      ...defaults,
      filter: "medium",
      query: " Second ",
      sort: "title",
      nodeId: "b",
      selectedFindingId: "first",
    };
    const result = selectReview(report, graph, state);
    expect(result.visibleFindings).toEqual([second]);
    expect(result.selectedFinding).toBe(second);
    expect(result.counts).toEqual({ visible: 1, total: 2 });
    expect(result.map.visibleFindingCountByNode).toEqual(
      new Map([
        ["a", 0],
        ["b", 1],
        ["c", 1],
      ]),
    );
    expect(result.map).toMatchObject({
      placed: 2,
      total: 2,
      nodeFindingLinks: 3,
    });
    expect(result.priorityTarget).toEqual({
      kind: "finding",
      finding: target,
      reset: { filter: "all", query: "", nodeId: null },
    });
    if (result.priorityTarget.kind !== "finding")
      throw new Error("Expected a target");
    const reopened = selectReview(report, graph, {
      ...state,
      ...result.priorityTarget.reset,
    });
    expect(reopened.selectedFinding).toBe(target);
    expect(reopened.banner).toEqual(result.banner);
    expect(
      selectReview(report, graph, {
        ...defaults,
        nodeId: "b",
        filter: "needed",
        query: "fi",
      }).priorityTarget,
    ).toMatchObject({ kind: "finding", reset: { nodeId: null } });
  });

  it("separates multiple attachments from one-hop context and ignores duplicate links and unknown findings", () => {
    const target = finding("first", "critical");
    const second = finding("second", "high");
    const report = reportWith(target, target, second);
    const graph = {
      ...graphWith(
        resource("a", "first", "first", "stale"),
        resource("b", "first"),
        resource("near"),
        resource("far"),
      ),
      edges: [
        { from: "a", to: "b" },
        { from: "b", to: "near" },
        { from: "near", to: "a" },
        { from: "near", to: "far" },
      ],
    };
    const result = selectReview(report, graph, defaults);
    expect(result.map).toMatchObject({
      nodeFindingLinks: 2,
      placed: 1,
      unplaced: 1,
      total: 2,
    });
    expect(result.map.visibleFindingCountByNode).toEqual(
      new Map([
        ["a", 1],
        ["b", 1],
        ["near", 0],
        ["far", 0],
      ]),
    );
    expect(result.placements.get("first")).toEqual({
      kind: "placed",
      attachedNodeIds: ["a", "b"],
      contextNodeIds: ["near"],
    });
    expect(result.placements.has("stale")).toBe(false);
    expect(result.priorityTarget).toMatchObject({
      kind: "finding",
      finding: target,
    });
  });

  it("keeps unplaced findings on a truncated 60-node graph and requires positive whole-account scope", () => {
    const target = finding("missing", "critical");
    const scoped = finding("account", "medium");
    const legacy = finding("legacy", "low");
    const invalid = finding("invalid", null);
    const graph = {
      ...graphWith(
        ...Array.from({ length: 60 }, (_, i) => resource(`node-${i}`)),
      ),
      truncated: true,
      account_findings: ["missing", "account", "legacy", "invalid"],
      unplaced_scopes: {
        missing: "resource-not-shown",
        account: "whole-account",
        invalid: "account",
      },
    };
    const report = reportWith(target, scoped, legacy, invalid);
    const result = selectReview(report, graph, defaults);
    expect(result.map).toMatchObject({
      available: true,
      truncated: true,
      placed: 0,
      unplaced: 4,
      total: 4,
    });
    expect(result.map.visibleFindingCountByNode.size).toBe(60);
    expect(result.placements.get("missing")).toEqual({
      kind: "not-placed",
      scope: "resource-not-shown",
    });
    expect(result.placements.get("account")).toEqual({
      kind: "not-placed",
      scope: "whole-account",
    });
    expect(result.placements.get("legacy")).toEqual({
      kind: "not-placed",
      scope: null,
    });
    expect(result.placements.get("invalid")).toEqual({
      kind: "not-placed",
      scope: null,
    });
    expect(result.priorityTarget).toMatchObject({
      kind: "finding",
      finding: target,
    });
    const old = selectReview(
      report,
      { ...graph, unplaced_scopes: undefined },
      defaults,
    );
    expect(old.placements.get("account")).toEqual({
      kind: "not-placed",
      scope: null,
    });
  });

  it("leaves pending jobs out of the ledger and retains a completed child with or without refreshed links", () => {
    const parent = finding("parent", "high");
    const child = finding("child", "critical");
    child.record.parent_finding_id = "parent";
    const report = reportWith(parent);
    const job = {
      job_id: "job",
      parent_finding_id: "parent",
      deadline: 100,
      failure_code: null,
    };
    const pending: ReviewReport = {
      ...report,
      deeper_jobs: [{ ...job, status: "pending" }],
    };
    const complete: ReviewReport = {
      ...pending,
      findings: [parent, child],
      deeper_jobs: [{ ...job, status: "complete" }],
    };
    const staleGraph = graphWith(resource("a", "parent"));
    const waiting = selectReview(pending, staleGraph, defaults);
    expect(waiting.counts).toEqual({ visible: 1, total: 1 });
    expect(waiting.priorityTarget).toMatchObject({
      kind: "finding",
      finding: parent,
    });
    const done = selectReview(complete, staleGraph, defaults);
    expect(done.map).toMatchObject({ placed: 1, unplaced: 1, total: 2 });
    expect(done.placements.get("child")).toEqual({
      kind: "not-placed",
      scope: null,
    });
    expect(done.priorityTarget).toMatchObject({
      kind: "finding",
      finding: child,
    });
    const refreshed = selectReview(
      complete,
      graphWith(resource("a", "parent", "child")),
      defaults,
    );
    expect(refreshed.map).toMatchObject({ placed: 2, unplaced: 0, total: 2 });
    expect(refreshed.placements.get("child")).toMatchObject({
      kind: "placed",
      attachedNodeIds: ["a"],
    });
    expect(refreshed.priorityTarget).toMatchObject({
      kind: "finding",
      finding: child,
    });
  });

  it("returns an empty selection and priority on an empty report, ignoring a mismatched graph", () => {
    const graph = { ...graphWith(resource("a", "stale")), review_id: "other" };
    const result = selectReview(reportWith(), graph, defaults);
    expect(result.counts).toEqual({ visible: 0, total: 0 });
    expect(result.visibleFindings).toEqual([]);
    expect(result.selectedFinding).toBeNull();
    expect(result.banner).toMatchObject({
      highRisk: 0,
      toReview: 0,
      confirmed: 0,
    });
    expect(result.priorityTarget).toEqual({ kind: "none" });
    expect(result.map).toMatchObject({
      available: false,
      nodeFindingLinks: 0,
      placed: 0,
      unplaced: 0,
      total: 0,
    });
    expect(result.map.visibleFindingCountByNode.size).toBe(0);
  });
});
