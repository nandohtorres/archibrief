import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  focusArchitecture,
  layoutFocusedArchitecture,
  type ArchitectureGraph,
} from "../../frontend/lib/architecture";

const DEMOS = join(__dirname, "../../frontend/public/demos/architecture");
const read = (id: string) =>
  JSON.parse(
    readFileSync(join(DEMOS, `${id}.json`), "utf-8"),
  ) as ArchitectureGraph;

const bank = read("breach-pattern");
const fec = read("fec-database");
const medicare = read("medicare-platform");

describe("focused architecture map", () => {
  it("folds the bank's network plumbing into one zone and its attachments into the EC2 box", () => {
    const focus = focusArchitecture(bank);
    expect(focus.boxes.map((box) => box.node.id).sort()).toEqual([
      "aws_iam_role.cg-banking-WAF-Role",
      "aws_instance.ec2-vulnerable-proxy-server",
      "aws_s3_bucket.cg-cardholder-data-bucket",
      "internet",
    ]);
    expect(focus.zones).toHaveLength(1);
    const [zone] = focus.zones;
    expect(zone.label).toBe("VPC cg-vpc · subnet cg-public-subnet-1");
    expect(zone.boxIds).toEqual(["aws_instance.ec2-vulnerable-proxy-server"]);
    expect(zone.members.map((node) => node.type).sort()).toEqual([
      "aws_internet_gateway",
      "aws_route_table",
      "aws_subnet",
      "aws_subnet",
      "aws_vpc",
    ]);
    const ec2 = focus.boxes.find((box) => box.node.type === "aws_instance")!;
    expect(ec2.subtitle).toBe("2 security groups · key pair");
    expect(ec2.zoneId).toBe(zone.id);
    // Every resource is drawn as a box, inside the zone, or in a subtitle.
    expect(focus.shown).toBe(12);
    expect(focus.total).toBe(12);
  });

  it("draws only edges the graph holds, once each", () => {
    for (const graph of [bank, fec, medicare]) {
      const focus = focusArchitecture(graph);
      const held = new Set(graph.edges.map(({ from, to }) => `${from}>${to}`));
      for (const edge of focus.edges)
        expect(held.has(`${edge.from}>${edge.to}`)).toBe(true);
      const pairs = focus.edges.map(
        ({ fromRef, toRef }) => `${fromRef}>${toRef}`,
      );
      expect(new Set(pairs).size).toBe(pairs.length);
    }
    // The bank has no EC2 -> role or role -> bucket link: none is drawn.
    expect(focusArchitecture(bank).edges).toEqual([
      {
        from: "internet",
        to: "aws_internet_gateway.cg-internet-gateway",
        fromRef: "internet",
        toRef: "zone:aws_vpc.cg-vpc",
      },
    ]);
  });

  it("keeps an attachment as its own box when something else links to it", () => {
    const focus = focusArchitecture(fec);
    // Internet links to the FEC security group, so it is not folded away.
    expect(focus.representation.get("aws_security_group.rds")).toEqual({
      kind: "box",
    });
    expect(
      focus.edges.some(
        (edge) =>
          edge.from === "internet" && edge.toRef === "aws_security_group.rds",
      ),
    ).toBe(true);
    // Internet stays outside the zone even though it links to the gateway.
    expect(
      focus.boxes.find((box) => box.node.id === "internet")?.zoneId,
    ).toBeNull();
    expect(focus.zones[0].boxIds.sort()).toEqual([
      "aws_db_subnet_group.rds",
      "aws_security_group.rds",
    ]);
    // Resources without findings or links to them stay under "Show all".
    expect(focus.representation.has("aws_db_parameter_group.fec_default")).toBe(
      false,
    );
    expect(focus.representation.has("aws_iam_role.rds_logs_role")).toBe(false);
  });

  it("shows every resource with findings, directly or through its zone or host", () => {
    for (const graph of [bank, fec, medicare]) {
      const focus = focusArchitecture(graph);
      for (const node of graph.nodes) {
        if (node.findings.length > 0)
          expect(focus.representation.has(node.id)).toBe(true);
      }
    }
    // Medicare has no network plumbing and almost no links: no zone, no Internet.
    const focus = focusArchitecture(medicare);
    expect(focus.zones).toEqual([]);
    expect(focus.boxes).toHaveLength(9);
  });

  it("fits the card on desktop and stacks on phones", () => {
    for (const graph of [bank, fec, medicare]) {
      const focus = focusArchitecture(graph);
      const wide = layoutFocusedArchitecture(focus, 990, false);
      expect(wide.width).toBe(990);
      for (const box of wide.boxes)
        expect(box.x + box.width).toBeLessThanOrEqual(990);
      const phone = layoutFocusedArchitecture(focus, 340, true);
      expect(phone.width).toBe(340);
      for (const box of phone.boxes)
        expect(box.x + box.width).toBeLessThanOrEqual(340);
      const tops = phone.boxes.map((box) => box.y);
      expect(new Set(tops).size).toBe(tops.length);
      for (const zone of phone.zones) {
        for (const box of phone.boxes.filter(
          (item) => item.zoneId === zone.id,
        )) {
          expect(box.y).toBeGreaterThanOrEqual(zone.y);
          expect(box.y + box.height).toBeLessThanOrEqual(zone.y + zone.height);
        }
      }
    }
  });
});
