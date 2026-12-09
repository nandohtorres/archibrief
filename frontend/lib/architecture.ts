// The architecture graph drawn in the report. It is built from the parsed
// Terraform without a model (backend/lambdas/rule_engine/architecture.py):
// nodes are resources the code creates, edges are references in the code,
// and findings sit on the resources they name.

export const ARCHITECTURE_LANES = [
  "internet",
  "edge",
  "network",
  "compute",
  "data",
  "security",
  "monitoring",
] as const;

export type ArchitectureLane = (typeof ARCHITECTURE_LANES)[number];

export const laneLabels: Record<ArchitectureLane, string> = {
  internet: "Internet",
  edge: "Edge",
  network: "Network",
  compute: "Compute",
  data: "Data",
  security: "Security & identity",
  monitoring: "Monitoring",
};

export interface ArchitectureNode {
  id: string;
  type: string;
  // The resource type in words ("security group").
  label: string;
  name: string;
  // The module path, empty in the root module.
  module?: string;
  lane: ArchitectureLane;
  // Resources folded into this one ("s3 bucket versioning").
  details: string[];
  findings: string[];
  // Set when count or for_each makes several copies.
  copies?: number | string;
}

export interface ArchitectureEdge {
  from: string;
  to: string;
}

export interface ArchitectureGraph {
  version: number;
  review_id?: string;
  lanes: ArchitectureLane[];
  nodes: ArchitectureNode[];
  edges: ArchitectureEdge[];
  account_findings: string[];
  // Optional wire data. Older graphs omit it and the current backend has no
  // whole-account label. Read individual entries through unplacedFindingScope.
  unplaced_scopes?: unknown;
  truncated: boolean;
}

export type UnplacedFindingScope =
  "module" | "resource-not-shown" | "unresolved-or-design" | "whole-account";

export function unplacedFindingScope(
  graph: ArchitectureGraph,
  findingId: string,
): UnplacedFindingScope | null {
  const scopes = graph.unplaced_scopes;
  if (
    !scopes ||
    typeof scopes !== "object" ||
    Array.isArray(scopes) ||
    !Object.prototype.hasOwnProperty.call(scopes, findingId)
  ) {
    return null;
  }
  const scope = (scopes as Record<string, unknown>)[findingId];
  switch (scope) {
    case "module":
    case "resource-not-shown":
    case "unresolved-or-design":
    case "whole-account":
      return scope;
    default:
      return null;
  }
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isLane(value: unknown): value is ArchitectureLane {
  return typeof value === "string" && (ARCHITECTURE_LANES as readonly string[]).includes(value);
}

function isNode(value: unknown): value is ArchitectureNode {
  if (typeof value !== "object" || value === null) return false;
  const node = value as Record<string, unknown>;
  return (
    typeof node.id === "string" &&
    typeof node.type === "string" &&
    typeof node.label === "string" &&
    typeof node.name === "string" &&
    (node.module === undefined || typeof node.module === "string") &&
    isLane(node.lane) &&
    isStringList(node.details) &&
    isStringList(node.findings) &&
    (node.copies === undefined ||
      typeof node.copies === "number" ||
      typeof node.copies === "string")
  );
}

export function isArchitectureGraph(value: unknown): value is ArchitectureGraph {
  if (typeof value !== "object" || value === null) return false;
  const graph = value as Record<string, unknown>;
  if (
    graph.version !== 1 ||
    !Array.isArray(graph.lanes) ||
    !graph.lanes.every(isLane) ||
    !Array.isArray(graph.nodes) ||
    !graph.nodes.every(isNode) ||
    !Array.isArray(graph.edges) ||
    !isStringList(graph.account_findings) ||
    typeof graph.truncated !== "boolean"
  ) {
    return false;
  }
  const ids = new Set((graph.nodes as ArchitectureNode[]).map((node) => node.id));
  return graph.edges.every((edge) => {
    if (typeof edge !== "object" || edge === null) return false;
    const { from, to } = edge as Record<string, unknown>;
    return typeof from === "string" && typeof to === "string" && ids.has(from) && ids.has(to);
  });
}

// Layout: one column per lane, resources stacked in each column.
export const NODE_WIDTH = 176;
export const NODE_HEIGHT = 76;
const COLUMN_WIDTH = 228;
const ROW_GAP = 18;
const PADDING = 16;
const LANE_HEADER = 34;

export interface PlacedNode extends ArchitectureNode {
  x: number;
  y: number;
}

export interface PlacedEdge extends ArchitectureEdge {
  path: string;
}

export interface ArchitectureLayout {
  width: number;
  height: number;
  lanes: { lane: ArchitectureLane; x: number }[];
  nodes: PlacedNode[];
  edges: PlacedEdge[];
}

const reviewLayouts = new WeakMap<ArchitectureGraph, ArchitectureLayout>();

// The two report drawings share coordinates for each graph snapshot. A refreshed
// graph can supply new resources and links, and old graphs can be collected.
export function reviewArchitectureLayout(graph: ArchitectureGraph): ArchitectureLayout {
  const cached = reviewLayouts.get(graph);
  if (cached) return cached;
  const layout = layoutArchitecture(graph);
  reviewLayouts.set(graph, layout);
  return layout;
}

function edgePath(source: PlacedNode, target: PlacedNode): string {
  const sy = source.y + NODE_HEIGHT / 2;
  const ty = target.y + NODE_HEIGHT / 2;
  if (source.x === target.x) {
    // Same column: bow out to the right.
    const x = source.x + NODE_WIDTH;
    const bow = Math.min(46, 12 + Math.abs(ty - sy) / 10);
    return `M ${x} ${sy} C ${x + bow} ${sy}, ${x + bow} ${ty}, ${x + 2} ${ty}`;
  }
  const rightward = target.x > source.x;
  const sx = rightward ? source.x + NODE_WIDTH : source.x;
  const tx = rightward ? target.x - 2 : target.x + NODE_WIDTH + 2;
  const mid = (sx + tx) / 2;
  return `M ${sx} ${sy} C ${mid} ${sy}, ${mid} ${ty}, ${tx} ${ty}`;
}

export function layoutArchitecture(graph: ArchitectureGraph): ArchitectureLayout {
  const lanes = graph.lanes.map((lane, index) => ({ lane, x: PADDING + index * COLUMN_WIDTH }));
  const laneX = new Map(lanes.map(({ lane, x }) => [lane, x]));
  const rows = new Map<ArchitectureLane, number>();
  const ordered = [...graph.nodes].sort(
    (a, b) =>
      (a.module ?? "").localeCompare(b.module ?? "") ||
      a.label.localeCompare(b.label) ||
      a.name.localeCompare(b.name),
  );
  const nodes: PlacedNode[] = [];
  for (const node of ordered) {
    const x = laneX.get(node.lane);
    if (x === undefined) continue;
    const row = rows.get(node.lane) ?? 0;
    rows.set(node.lane, row + 1);
    nodes.push({ ...node, x, y: PADDING + LANE_HEADER + row * (NODE_HEIGHT + ROW_GAP) });
  }
  const placed = new Map(nodes.map((node) => [node.id, node]));
  const edges: PlacedEdge[] = [];
  for (const edge of graph.edges) {
    const source = placed.get(edge.from);
    const target = placed.get(edge.to);
    if (source && target) edges.push({ ...edge, path: edgePath(source, target) });
  }
  const tallest = Math.max(1, ...rows.values());
  return {
    width: PADDING * 2 + Math.max(0, lanes.length - 1) * COLUMN_WIDTH + NODE_WIDTH + 36,
    height: PADDING * 2 + LANE_HEADER + tallest * (NODE_HEIGHT + ROW_GAP) - ROW_GAP,
    lanes,
    nodes,
    edges,
  };
}

// ---------------------------------------------------------------------------
// The focused map (step 8). It keeps the hand-drawn demo's look but draws
// only what the graph holds:
// - resources with findings, their direct neighbours, and Internet when it
//   links to something drawn;
// - subnets, route tables, gateways and the VPC become a labelled zone around
//   the resources that reference them;
// - security groups and key pairs become a subtitle on the resource that uses
//   them, when nothing else links to them;
// - an edge is drawn only between two drawn things the graph links directly.
//   A link to zone plumbing is drawn to the zone's border. Nothing is
//   inferred, and "Show all" still draws the full lane view.

// Network plumbing that becomes a zone.
const ZONE_TYPES = new Set([
  "aws_vpc",
  "aws_default_vpc",
  "aws_subnet",
  "aws_default_subnet",
  "aws_route_table",
  "aws_default_route_table",
  "aws_route",
  "aws_route_table_association",
  "aws_main_route_table_association",
  "aws_internet_gateway",
  "aws_egress_only_internet_gateway",
  "aws_internet_gateway_attachment",
  "aws_network_acl",
  "aws_default_network_acl",
  "aws_vpc_dhcp_options",
  "aws_vpc_dhcp_options_association",
]);

// Attachments that become a subtitle on the resource that uses them.
const ATTACHMENT_TYPES = new Set([
  "aws_security_group",
  "aws_default_security_group",
  "aws_key_pair",
  "aws_iam_instance_profile",
]);

const VPC_TYPES = new Set(["aws_vpc", "aws_default_vpc"]);
const SUBNET_TYPES = new Set(["aws_subnet", "aws_default_subnet"]);

export interface FocusZone {
  id: string;
  label: string;
  // Every plumbing resource drawn as this zone.
  members: ArchitectureNode[];
  boxIds: string[];
  // Findings on the zone's plumbing, without duplicates.
  findings: string[];
}

export interface FocusBox {
  node: ArchitectureNode;
  zoneId: string | null;
  // Attachments folded into this box's subtitle.
  folded: ArchitectureNode[];
  subtitle: string | null;
}

export interface FocusedArchitecture {
  boxes: FocusBox[];
  zones: FocusZone[];
  // Graph edges, each drawn once between two drawn things.
  edges: { from: string; to: string; fromRef: string; toRef: string }[];
  // How each graph node is drawn: as its own box, inside a zone, folded into
  // one or more boxes, or not at all (only under "Show all").
  representation: ReadonlyMap<
    string,
    { kind: "box" } | { kind: "zone"; zoneId: string } | { kind: "folded"; hostIds: string[] }
  >;
  total: number;
  // Resources drawn as boxes, zones or subtitles.
  shown: number;
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function foldedSubtitle(folded: ArchitectureNode[]): string | null {
  if (folded.length === 0) return null;
  const byLabel = new Map<string, ArchitectureNode[]>();
  const order = [...ATTACHMENT_TYPES];
  const sorted = [...folded].sort(
    (a, b) => order.indexOf(a.type) - order.indexOf(b.type) || a.name.localeCompare(b.name),
  );
  for (const node of sorted) byLabel.set(node.label, [...(byLabel.get(node.label) ?? []), node]);
  return [...byLabel]
    .map(([label, nodes]) => (nodes.length === 1 ? label : plural(nodes.length, label)))
    .join(" · ");
}

const focusCache = new WeakMap<object, FocusedArchitecture>();

// Cached per graph or layout snapshot, like the lane layout.
export function reviewArchitectureFocus(
  graph: Pick<ArchitectureGraph, "nodes" | "edges">,
): FocusedArchitecture {
  const cached = focusCache.get(graph);
  if (cached) return cached;
  const focus = focusArchitecture(graph);
  focusCache.set(graph, focus);
  return focus;
}

export function focusArchitecture(
  graph: Pick<ArchitectureGraph, "nodes" | "edges">,
): FocusedArchitecture {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const isZone = (id: string) => ZONE_TYPES.has(byId.get(id)?.type ?? "");
  const isAttachment = (id: string) => ATTACHMENT_TYPES.has(byId.get(id)?.type ?? "");
  const neighbours = new Map<string, Set<string>>();
  const references = new Set<string>();
  for (const { from, to } of graph.edges) {
    if (from === to) continue;
    references.add(`${from}\u0000${to}`);
    for (const [a, b] of [
      [from, to],
      [to, from],
    ]) {
      const set = neighbours.get(a) ?? new Set<string>();
      set.add(b);
      neighbours.set(a, set);
    }
  }
  const around = (id: string) => neighbours.get(id) ?? new Set<string>();

  // Plumbing components: plumbing linked to plumbing, so a VPC, its subnets,
  // route tables and gateway form one candidate zone.
  const zoneOf = new Map<string, string>();
  const components: string[][] = [];
  for (const node of graph.nodes) {
    if (!isZone(node.id) || zoneOf.has(node.id)) continue;
    const component: string[] = [];
    const queue = [node.id];
    zoneOf.set(node.id, node.id);
    while (queue.length) {
      const id = queue.shift()!;
      component.push(id);
      for (const next of around(id)) {
        if (isZone(next) && !zoneOf.has(next)) {
          zoneOf.set(next, node.id);
          queue.push(next);
        }
      }
    }
    // Name the zone after its VPC when it has one.
    const vpc = component.find((id) => VPC_TYPES.has(byId.get(id)!.type));
    const key = vpc ?? component[0];
    for (const id of component) zoneOf.set(id, key);
    components.push(component);
  }

  // Resources that matter: those with findings and their direct neighbours.
  const withFindings = graph.nodes.filter((node) => node.findings.length > 0 && !isZone(node.id));
  const shown = new Set<string>();
  for (const node of withFindings) {
    shown.add(node.id);
    for (const next of around(node.id)) if (!isZone(next)) shown.add(next);
  }

  // Fold an attachment into the resources that reference it, when every
  // other link it has is to zone plumbing.
  const foldedInto = new Map<string, string[]>();
  for (const id of [...shown]) {
    if (!isAttachment(id)) continue;
    const others = [...around(id)].filter((next) => !isZone(next));
    const hosts = others.filter(
      (next) => references.has(`${next}\u0000${id}`) && !isAttachment(next) && next !== "internet",
    );
    if (hosts.length === 0 || hosts.length !== others.length) continue;
    const drawnHosts = hosts.filter((host) => shown.has(host));
    if (drawnHosts.length === 0) continue;
    foldedInto.set(id, drawnHosts);
  }
  // A folded attachment with findings pulls in its hosts (already neighbours).
  const boxIds = [...shown].filter((id) => !foldedInto.has(id));

  // Zone membership: a box sits in a zone when it, or an attachment folded
  // into it, links directly to that zone's plumbing.
  const memberOf = new Map<string, string>();
  const subnetsOf = new Map<string, Set<string>>();
  for (const id of boxIds) {
    // Internet is outside every zone; its link to a gateway is drawn instead.
    if (id === "internet") continue;
    const via = [id, ...[...foldedInto].filter(([, hosts]) => hosts.includes(id)).map(([a]) => a)];
    for (const source of via) {
      for (const next of around(source)) {
        const zone = zoneOf.get(next);
        if (!zone) continue;
        if (!memberOf.has(id)) memberOf.set(id, zone);
        if (memberOf.get(id) !== zone) continue;
        if (SUBNET_TYPES.has(byId.get(next)!.type)) {
          const set = subnetsOf.get(zone) ?? new Set<string>();
          set.add(next);
          subnetsOf.set(zone, set);
        }
      }
    }
  }

  const zones: FocusZone[] = [];
  const zoneNodeIds = new Set<string>();
  for (const component of components) {
    const key = zoneOf.get(component[0])!;
    const members = boxIds.filter((id) => memberOf.get(id) === key);
    if (members.length === 0) {
      // No resource to draw around: plumbing with findings is drawn as boxes.
      for (const id of component) if (byId.get(id)!.findings.length > 0) boxIds.push(id);
      continue;
    }
    const nodes = component.map((id) => byId.get(id)!);
    const vpc = nodes.find((node) => VPC_TYPES.has(node.type));
    const subnets = [...(subnetsOf.get(key) ?? [])].map((id) => byId.get(id)!);
    const parts = [vpc ? `VPC ${vpc.name}` : "Network"];
    if (subnets.length === 1) parts.push(`subnet ${subnets[0].name}`);
    else if (subnets.length > 1) parts.push(plural(subnets.length, "subnet"));
    zones.push({
      id: key,
      label: parts.join(" · "),
      members: nodes,
      boxIds: members,
      findings: [...new Set(nodes.flatMap((node) => node.findings))],
    });
    for (const id of component) zoneNodeIds.add(id);
  }

  // Internet, when it links to something drawn.
  const internet = byId.get("internet");
  if (
    internet &&
    !boxIds.includes("internet") &&
    [...around("internet")].some(
      (next) => (boxIds.includes(next) && !foldedInto.has(next)) || zoneNodeIds.has(next),
    )
  ) {
    boxIds.push("internet");
  }

  const representation = new Map<
    string,
    { kind: "box" } | { kind: "zone"; zoneId: string } | { kind: "folded"; hostIds: string[] }
  >();
  for (const id of boxIds) representation.set(id, { kind: "box" });
  for (const zone of zones) {
    for (const node of zone.members) representation.set(node.id, { kind: "zone", zoneId: zone.id });
  }
  for (const [id, hosts] of foldedInto) representation.set(id, { kind: "folded", hostIds: hosts });

  const boxSet = new Set(boxIds);
  const boxes: FocusBox[] = graph.nodes
    .filter((node) => boxSet.has(node.id))
    .map((node) => {
      const order = [...ATTACHMENT_TYPES];
      const folded = [...foldedInto]
        .filter(([, hosts]) => hosts.includes(node.id))
        .map(([id]) => byId.get(id)!)
        .sort(
          (a, b) => order.indexOf(a.type) - order.indexOf(b.type) || a.name.localeCompare(b.name),
        );
      return {
        node,
        zoneId: memberOf.get(node.id) ?? null,
        folded,
        subtitle: foldedSubtitle(folded),
      };
    });

  // Edges: both ends drawn, and not a box's link to its own zone (the zone
  // already shows it). Links through a folded attachment are not redrawn.
  const refOf = (id: string): string | null => {
    const shownAs = representation.get(id);
    if (!shownAs || shownAs.kind === "folded") return null;
    return shownAs.kind === "box" ? id : `zone:${shownAs.zoneId}`;
  };
  const edges: FocusedArchitecture["edges"] = [];
  const drawn = new Set<string>();
  for (const { from, to } of graph.edges) {
    const fromRef = refOf(from);
    const toRef = refOf(to);
    if (!fromRef || !toRef || fromRef === toRef) continue;
    const zoneEnd = fromRef.startsWith("zone:")
      ? fromRef
      : toRef.startsWith("zone:")
        ? toRef
        : null;
    const boxEnd = zoneEnd === fromRef ? to : from;
    if (zoneEnd && memberOf.get(boxEnd) === zoneEnd.slice(5)) continue;
    const key = `${fromRef}\u0000${toRef}`;
    if (drawn.has(key)) continue;
    drawn.add(key);
    edges.push({ from, to, fromRef, toRef });
  }

  return {
    boxes,
    zones,
    edges,
    representation,
    total: graph.nodes.length,
    shown: representation.size,
  };
}

export interface FocusPlacedBox extends FocusBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FocusPlacedZone extends FocusZone {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FocusLayout {
  vertical: boolean;
  width: number;
  height: number;
  boxes: FocusPlacedBox[];
  zones: FocusPlacedZone[];
  edges: { from: string; to: string; fromRef: string; toRef: string; path: string }[];
}

// 8px grid (DESIGN-SYSTEM.md): 16 inside a component, 24 to 64 between.
const F_PAD = 16;
const F_BOX_HEIGHT = 88;
const F_STACK_GAP = 24;
const F_ZONE_PAD = 16;
// Zone labels are 11px uppercase mono (about 7px a character) and wrap.
const F_ZONE_CHAR = 7.1;
const F_ZONE_LINE = 16;

function zoneHead(label: string, width: number): number {
  const lines = Math.max(1, Math.ceil((label.length * F_ZONE_CHAR) / Math.max(width - 32, 80)));
  return 16 + lines * F_ZONE_LINE + 8;
}
const F_COLUMN_GAP = 40;
const F_MIN_BOX = 168;
const F_MAX_BOX = 280;
// Room on the right of a phone map for links that bow around boxes.
const F_GUTTER = 40;

type Unit =
  | { kind: "zone"; zone: FocusZone; boxes: FocusBox[]; rank: number }
  | { kind: "box"; box: FocusBox; rank: number };

function laneRank(lane: ArchitectureLane): number {
  return ARCHITECTURE_LANES.indexOf(lane);
}

function byLaneThenName(a: FocusBox, b: FocusBox): number {
  return (
    laneRank(a.node.lane) - laneRank(b.node.lane) ||
    a.node.label.localeCompare(b.node.label) ||
    a.node.name.localeCompare(b.node.name)
  );
}

function focusUnits(focus: FocusedArchitecture): Unit[] {
  const units: Unit[] = [];
  for (const zone of focus.zones) {
    const boxes = focus.boxes.filter((box) => box.zoneId === zone.id).sort(byLaneThenName);
    units.push({
      kind: "zone",
      zone,
      boxes,
      rank: Math.min(laneRank("network"), ...boxes.map((box) => laneRank(box.node.lane))),
    });
  }
  const loose = focus.boxes.filter((box) => box.zoneId === null);
  const rank = new Map(loose.map((box) => [box.node.id, laneRank(box.node.lane)]));
  // Two linked resources in the same lane sit in neighbouring columns.
  for (let pass = 0; pass < 3; pass++) {
    for (const { from, to } of focus.edges) {
      const a = rank.get(from);
      const b = rank.get(to);
      if (a !== undefined && b !== undefined && a === b && from !== "internet") {
        rank.set(from, a + 0.5);
      }
    }
  }
  for (const box of loose) units.push({ kind: "box", box, rank: rank.get(box.node.id)! });
  return units.sort(
    (a, b) =>
      a.rank - b.rank ||
      (a.kind === "zone" ? 0 : 1) - (b.kind === "zone" ? 0 : 1) ||
      (a.kind === "box" && b.kind === "box" ? byLaneThenName(a.box, b.box) : 0),
  );
}

function sideCurve(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): string {
  const ay = a.y + a.height / 2;
  const by = b.y + b.height / 2;
  if (Math.abs(a.x - b.x) < 1 || (a.x < b.x + b.width && b.x < a.x + a.width)) {
    // Same column: bow out to the right.
    const right = Math.max(a.x + a.width, b.x + b.width);
    const bow = Math.min(32, 12 + Math.abs(by - ay) / 12);
    return `M ${a.x + a.width} ${ay} C ${right + bow} ${ay}, ${right + bow} ${by}, ${b.x + b.width + 2} ${by}`;
  }
  const rightward = b.x > a.x;
  const sx = rightward ? a.x + a.width : a.x;
  const tx = rightward ? b.x - 2 : b.x + b.width + 2;
  const mid = (sx + tx) / 2;
  return `M ${sx} ${ay} C ${mid} ${ay}, ${mid} ${by}, ${tx} ${by}`;
}

// Phones stack everything in one column. A resource that references another
// loose resource sits right under it, so most links are short.
function stackOrder(units: Unit[], focus: FocusedArchitecture): Unit[] {
  const order = [...units];
  const at = (id: string) =>
    order.findIndex((unit) => unit.kind === "box" && unit.box.node.id === id);
  for (const { from, to } of focus.edges) {
    if (from === "internet" || to === "internet") continue;
    const source = at(from);
    if (source < 0 || at(to) < 0 || source === at(to) + 1) continue;
    const [unit] = order.splice(source, 1);
    order.splice(at(to) + 1, 0, unit);
  }
  return order;
}

// Lays the focused map out for the space it has: left to right on wider
// screens, stacked top to bottom on phones.
export function layoutFocusedArchitecture(
  focus: FocusedArchitecture,
  available: number,
  vertical: boolean,
): FocusLayout {
  const units = focusUnits(focus);
  const boxes: FocusPlacedBox[] = [];
  const zones: FocusPlacedZone[] = [];
  let width: number;
  let height: number;

  if (vertical) {
    width = Math.max(available, 280);
    const boxWidth = width - F_PAD * 2 - F_GUTTER;
    let y = F_PAD;
    for (const unit of stackOrder(units, focus)) {
      if (unit.kind === "box") {
        boxes.push({ ...unit.box, x: F_PAD, y, width: boxWidth, height: F_BOX_HEIGHT });
        y += F_BOX_HEIGHT + F_STACK_GAP;
        continue;
      }
      const top = y;
      y += zoneHead(unit.zone.label, boxWidth);
      for (const box of unit.boxes) {
        boxes.push({
          ...box,
          x: F_PAD + F_ZONE_PAD,
          y,
          width: boxWidth - F_ZONE_PAD * 2,
          height: F_BOX_HEIGHT,
        });
        y += F_BOX_HEIGHT + F_ZONE_PAD;
      }
      zones.push({ ...unit.zone, x: F_PAD, y: top, width: boxWidth, height: y - top });
      y += F_STACK_GAP;
    }
    height = y - F_STACK_GAP + F_PAD;
  } else {
    const ranks = [...new Set(units.map((unit) => unit.rank))].sort((a, b) => a - b);
    const columns = ranks.map((rank) => units.filter((unit) => unit.rank === rank));
    const zoneColumns = columns.filter((column) => column.some((unit) => unit.kind === "zone"));
    const spare =
      available -
      F_PAD * 2 -
      (columns.length - 1) * F_COLUMN_GAP -
      zoneColumns.length * F_ZONE_PAD * 2;
    const boxWidth = Math.max(F_MIN_BOX, Math.min(F_MAX_BOX, Math.floor(spare / columns.length)));
    const columnHeight = (column: Unit[]) =>
      column.reduce(
        (sum, unit) =>
          sum +
          (unit.kind === "box"
            ? F_BOX_HEIGHT
            : zoneHead(unit.zone.label, boxWidth + F_ZONE_PAD * 2) +
              unit.boxes.length * (F_BOX_HEIGHT + F_ZONE_PAD)),
        0,
      ) +
      (column.length - 1) * F_STACK_GAP;
    const tallest = Math.max(...columns.map(columnHeight), F_BOX_HEIGHT);
    const used =
      columns.length * boxWidth +
      (columns.length - 1) * F_COLUMN_GAP +
      zoneColumns.length * F_ZONE_PAD * 2;
    // Center the drawing when it is narrower than its card.
    let x = F_PAD + Math.max(0, Math.floor((available - F_PAD * 2 - used) / 2));
    for (const column of columns) {
      const hasZone = column.some((unit) => unit.kind === "zone");
      const columnWidth = boxWidth + (hasZone ? F_ZONE_PAD * 2 : 0);
      let y = F_PAD + (tallest - columnHeight(column)) / 2;
      for (const unit of column) {
        if (unit.kind === "box") {
          boxes.push({
            ...unit.box,
            x: x + (hasZone ? F_ZONE_PAD : 0),
            y,
            width: boxWidth,
            height: F_BOX_HEIGHT,
          });
          y += F_BOX_HEIGHT + F_STACK_GAP;
          continue;
        }
        const top = y;
        y += zoneHead(unit.zone.label, columnWidth);
        for (const box of unit.boxes) {
          boxes.push({ ...box, x: x + F_ZONE_PAD, y, width: boxWidth, height: F_BOX_HEIGHT });
          y += F_BOX_HEIGHT + F_ZONE_PAD;
        }
        zones.push({ ...unit.zone, x, y: top, width: columnWidth, height: y - top });
        y += F_STACK_GAP;
      }
      x += columnWidth + F_COLUMN_GAP;
    }
    width = Math.max(available, x - F_COLUMN_GAP + F_PAD);
    height = tallest + F_PAD * 2;
  }

  const rects = new Map<string, { x: number; y: number; width: number; height: number }>();
  for (const box of boxes) rects.set(box.node.id, box);
  for (const zone of zones) rects.set(`zone:${zone.id}`, zone);
  let bows = 0;
  const edges = focus.edges.flatMap((edge) => {
    const a = rects.get(edge.fromRef);
    const b = rects.get(edge.toRef);
    if (!a || !b) return [];
    if (!vertical) return [{ ...edge, path: sideCurve(a, b) }];
    // Phones: a short straight arrow between neighbours in the stack, and a
    // bow through the right-hand gutter, each in its own track, otherwise.
    const [upper, lower] = a.y < b.y ? [a, b] : [b, a];
    const gap = lower.y - (upper.y + upper.height);
    if (gap >= 0 && gap <= F_STACK_GAP) {
      const x = Math.min(upper.x + upper.width, lower.x + lower.width) - 48;
      const [y1, y2] =
        a === upper ? [upper.y + upper.height, lower.y - 2] : [lower.y, upper.y + upper.height + 2];
      return [{ ...edge, path: `M ${x} ${y1} L ${x} ${y2}` }];
    }
    const track = 8 + (bows++ % 4) * 8;
    const ay = a.y + Math.min(a.height / 2, 24);
    const by = b.y + Math.min(b.height / 2, 24);
    const right = Math.max(a.x + a.width, b.x + b.width) + track;
    return [
      {
        ...edge,
        path: `M ${a.x + a.width} ${ay} C ${right} ${ay}, ${right} ${by}, ${b.x + b.width + 2} ${by}`,
      },
    ];
  });
  return { vertical, width, height, boxes, zones, edges };
}
