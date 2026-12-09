import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  NODE_HEIGHT,
  NODE_WIDTH,
  isArchitectureGraph,
  layoutArchitecture,
  reviewArchitectureLayout,
  type ArchitectureGraph,
} from "../../frontend/lib/architecture";

const DEMOS = join(__dirname, "../../frontend/public/demos");

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(join(DEMOS, path), "utf-8"));
}

const index = readJson("demos.json") as { demos: { id: string }[] };
const placementBaseline = [
  { id: "breach-pattern", edges: 14, links: 15, placed: 11, unplaced: 1, total: 12 },
  { id: "medicare-platform", edges: 1, links: 10, placed: 7, unplaced: 2, total: 9 },
  { id: "fec-database", edges: 18, links: 24, placed: 12, unplaced: 2, total: 14 },
];
const bankChainId = "d4831d89-2615-442e-bf98-81d30627e116";

function graph(overrides: Partial<ArchitectureGraph> = {}): ArchitectureGraph {
  return {
    version: 1,
    lanes: ["network", "compute"],
    nodes: [
      {
        id: "vpc",
        type: "aws_vpc",
        label: "vpc",
        name: "main",
        lane: "network",
        details: [],
        findings: [],
      },
      {
        id: "sg",
        type: "aws_security_group",
        label: "security group",
        name: "web",
        lane: "network",
        details: [],
        findings: ["f1"],
      },
      {
        id: "ec2",
        type: "aws_instance",
        label: "instance",
        name: "proxy",
        lane: "compute",
        details: [],
        findings: [],
        copies: 2,
      },
    ],
    edges: [
      { from: "ec2", to: "sg" },
      { from: "sg", to: "vpc" },
    ],
    account_findings: [],
    truncated: false,
    ...overrides,
  };
}

describe("architecture graph (lib/architecture.ts)", () => {
  it("has a placement baseline for every shipped demo", () => {
    expect(placementBaseline.map(({ id }) => id).sort()).toEqual(index.demos.map(({ id }) => id).sort());
  });

  for (const { id, edges, links, placed, unplaced, total } of placementBaseline) {
    it(`locks graph links and finding placement for ${id}`, () => {
      const shipped = readJson(`architecture/${id}.json`);
      const report = readJson(`reports/${id}.json`) as {
        review_id: string;
        findings: { record: { finding_id: string } }[];
      };
      expect(isArchitectureGraph(shipped)).toBe(true);
      const built = shipped as ArchitectureGraph & { unplaced_scopes: Record<string, string> };
      expect(built.review_id).toBe(report.review_id);
      const ids = report.findings.map(({ record }) => record.finding_id);
      const nodeLinks = built.nodes.flatMap((node) => node.findings);
      const placedIds = new Set(nodeLinks);
      const unplacedIds = ids.filter((findingId) => !placedIds.has(findingId));
      expect(ids).toHaveLength(total);
      expect(new Set(ids).size).toBe(total);
      expect(built.edges).toHaveLength(edges);
      expect(nodeLinks).toHaveLength(links);
      expect(placedIds.size).toBe(placed);
      expect(unplacedIds).toHaveLength(unplaced);
      expect(new Set([...placedIds, ...unplacedIds])).toEqual(new Set(ids));
      // The v1 graph's legacy field also holds unplaced findings of unknown scope.
      expect([...built.account_findings].sort()).toEqual([...unplacedIds].sort());
      expect(Object.keys(built.unplaced_scopes).sort()).toEqual([...unplacedIds].sort());
      for (const node of built.nodes) {
        expect(new Set(node.findings).size).toBe(node.findings.length);
      }
    });
  }

  it("attaches the bank demo's attack-chain finding only to the EC2 proxy", () => {
    const built = readJson("architecture/breach-pattern.json") as ArchitectureGraph;
    expect(built.nodes.filter(({ findings }) => findings.includes(bankChainId))).toEqual([
      expect.objectContaining({ id: "aws_instance.ec2-vulnerable-proxy-server", type: "aws_instance" }),
    ]);
    expect(built.account_findings).not.toContain(bankChainId);
  });

  it("rejects malformed graphs", () => {
    expect(isArchitectureGraph(graph())).toBe(true);
    expect(isArchitectureGraph({ ...graph(), version: 2 })).toBe(false);
    expect(
      isArchitectureGraph(graph({ edges: [{ from: "ec2", to: "missing" }] })),
    ).toBe(false);
    expect(
      isArchitectureGraph(
        graph({ lanes: ["network", "nowhere" as "network"] }),
      ),
    ).toBe(false);
    const [first, ...rest] = graph().nodes;
    expect(
      isArchitectureGraph(
        graph({
          nodes: [{ ...first, findings: "f1" as unknown as string[] }, ...rest],
        }),
      ),
    ).toBe(false);
    expect(isArchitectureGraph(null)).toBe(false);
  });

  it("lays out one column per lane with no overlapping nodes", () => {
    const layout = layoutArchitecture(graph());
    const [network, compute] = layout.lanes;
    expect(compute.x).toBeGreaterThan(network.x + NODE_WIDTH);
    const inNetwork = layout.nodes.filter((n) => n.lane === "network");
    expect(inNetwork.map((n) => n.x)).toEqual([network.x, network.x]);
    const [upper, lower] = [...inNetwork].sort((a, b) => a.y - b.y);
    expect(lower.y).toBeGreaterThanOrEqual(upper.y + NODE_HEIGHT);
    for (const node of layout.nodes) {
      expect(node.x + NODE_WIDTH).toBeLessThanOrEqual(layout.width);
      expect(node.y + NODE_HEIGHT).toBeLessThanOrEqual(layout.height);
    }
  });

  it("draws every edge between placed nodes", () => {
    const layout = layoutArchitecture(graph());
    expect(layout.edges).toHaveLength(2);
    for (const edge of layout.edges)
      expect(edge.path).toMatch(/^M [\d.]+ [\d.]+ C /);
  });

  it("reuses a layout across report drawings and updates it for a replacement graph", () => {
    const snapshot = graph();
    const overview = reviewArchitectureLayout(snapshot);
    expect(reviewArchitectureLayout(snapshot)).toBe(overview);
    expect(reviewArchitectureLayout({ ...snapshot, edges: [] }).edges).toEqual(
      [],
    );
    expect(reviewArchitectureLayout(snapshot)).toBe(overview);
  });
});
