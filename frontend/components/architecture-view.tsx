"use client";

import {
  memo,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  NODE_HEIGHT,
  NODE_WIDTH,
  laneLabels,
  layoutFocusedArchitecture,
  reviewArchitectureFocus,
  reviewArchitectureLayout,
  type ArchitectureGraph,
  type ArchitectureLayout,
  type ArchitectureNode,
  type FocusedArchitecture,
  type FocusPlacedBox,
  type PlacedNode,
  type UnplacedFindingScope,
} from "@/lib/architecture";
import { assessmentFor, compareAssessments } from "@/lib/assessment";
import type { ReportFinding } from "@/lib/contracts";
import type { FindingPlacement, selectReview } from "@/lib/review-selection";
import { formatFindingId } from "@/lib/workflow";
import { AssessmentTag } from "./assessment-tag";

type NodeMark = "attached" | "context" | "other";
// A box or zone that holds a highlighted resource folded into it.
type DrawnMark = NodeMark | "contains-attached";
// Overview colours: critical or high risk, any other finding, or none shown.
export type NodeRisk = "high" | "review" | "none";

function copiesLabel(copies: ArchitectureNode["copies"]): string | null {
  if (copies === undefined) return null;
  return typeof copies === "number" ? `×${copies}` : "× several";
}

function resourceLabel(node: ArchitectureNode): string {
  return `${node.label} ${node.name}${node.module ? ` in ${node.module}` : ""}`;
}

function findingCount(count: number): string {
  return count === 0 ? "no findings shown" : `${count} finding${count === 1 ? "" : "s"}`;
}

function NodeText({ node }: { node: PlacedNode }) {
  const copies = copiesLabel(node.copies);
  return (
    <>
      <span className="architecture-node-type">
        {node.label}
        {copies && <em>{copies}</em>}
      </span>
      <strong>{node.name}</strong>
      {node.module && <span className="architecture-node-module">{node.module}</span>}
    </>
  );
}

// Groups a box's folded attachments for its subtitle: "2 security groups ·
// key pair", with the findings they hold when the list shows any.
function foldedGroups(folded: readonly ArchitectureNode[], visible?: ReadonlySet<string>) {
  const groups = new Map<string, ArchitectureNode[]>();
  for (const node of folded) groups.set(node.label, [...(groups.get(node.label) ?? []), node]);
  return [...groups].map(([label, nodes]) => {
    const findings = new Set(
      nodes.flatMap((node) => node.findings).filter((id) => !visible || visible.has(id)),
    );
    return {
      text: nodes.length === 1 ? label : `${nodes.length} ${label}s`,
      names: nodes.map((node) => node.name),
      label,
      findings: findings.size,
    };
  });
}

function foldedSubtitle(folded: readonly ArchitectureNode[]) {
  return foldedGroups(folded)
    .map(({ text }) => text)
    .join(" · ");
}

function foldedName(folded: readonly ArchitectureNode[], visible?: ReadonlySet<string>) {
  return foldedGroups(folded, visible)
    .map(
      ({ label, names, findings }) =>
        `${names.length === 1 ? label : `${label}s`} ${names.join(" and ")}${
          findings ? ` (${findingCount(findings)})` : ""
        }`,
    )
    .join(", ");
}

function FocusNodeText({ box }: { box: FocusPlacedBox }) {
  const copies = copiesLabel(box.node.copies);
  // The subtitle names the attachments; their findings are in the box's name
  // and the panel, so the line stays short enough to read.
  const subtitle = box.folded.length ? foldedSubtitle(box.folded) : (box.node.module ?? null);
  return (
    <>
      <span className="architecture-node-type">
        {box.node.label}
        {copies && <em>{copies}</em>}
      </span>
      <strong>{box.node.name}</strong>
      {subtitle && (
        <span className="focus-node-subtitle" data-folded={box.folded.length ? "" : undefined}>
          {subtitle}
        </span>
      )}
    </>
  );
}

interface DrawingProps {
  layout: ArchitectureLayout;
  // When given, the focused map is drawn first and "Show all" draws the lanes.
  focus?: FocusedArchitecture | null;
  label?: string;
  selectedId?: string | null;
  onSelect?: (id: string) => void;
  counts?: ReadonlyMap<string, number>;
  risks?: ReadonlyMap<string, NodeRisk>;
  // Findings the list shows, for the counts on zones and subtitles.
  visible?: ReadonlySet<string>;
  marks?: ReadonlyMap<string, NodeMark>;
  preview?: boolean;
}

interface Room {
  width: number;
  vertical: boolean;
}

// Keep both report views on the same geometry for a given card size. A finding
// changes only the emphasis on resource boxes.
const ArchitectureDrawing = memo(function ArchitectureDrawing({
  layout,
  focus = null,
  label,
  selectedId,
  onSelect,
  counts,
  risks,
  visible,
  marks,
  preview = false,
}: DrawingProps) {
  const marker = useId();
  const canvasRef = useRef<HTMLDivElement>(null);
  const boardRef = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState<"horizontal" | "vertical" | "both" | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [room, setRoom] = useState<Room | null>(null);
  const focused = focus !== null && !showAll;
  const drawn = useMemo(
    () =>
      focused
        ? layoutFocusedArchitecture(focus, room?.width ?? 960, room?.vertical ?? false)
        : null,
    [focused, focus, room],
  );
  const boardWidth = drawn ? drawn.width : layout.width;
  const boardHeight = drawn ? drawn.height : layout.height;

  const frameResources = useCallback((nodeId?: string) => {
    const canvas = canvasRef.current;
    const board = boardRef.current;
    if (!canvas || !board || !canvas.clientWidth) return;
    const attached = [
      ...board.querySelectorAll<HTMLElement>(
        '[data-map-mark="attached"], [data-map-mark="contains-attached"]',
      ),
    ];
    const targets = nodeId ? attached.filter((node) => node.dataset.nodeId === nodeId) : attached;
    const [first] = targets;
    if (!first) return;

    const viewport = canvas.getBoundingClientRect();
    const boxes = targets.map((node) => node.getBoundingClientRect());
    const left = Math.min(...boxes.map((box) => box.left));
    const right = Math.max(...boxes.map((box) => box.right));
    const top = Math.min(...boxes.map((box) => box.top));
    const bottom = Math.max(...boxes.map((box) => box.bottom));
    const firstBox = first.getBoundingClientRect();
    // Start at the first resource when the group exceeds the viewport. The
    // controls above the drawing can center any of the other attachments.
    canvas.scrollTo({
      left:
        canvas.scrollLeft +
        (right - left <= canvas.clientWidth
          ? (left + right - canvas.clientWidth) / 2
          : firstBox.left - 8) -
        viewport.left,
      top:
        canvas.scrollTop +
        (bottom - top <= canvas.clientHeight
          ? (top + bottom - canvas.clientHeight) / 2
          : firstBox.top - 8) -
        viewport.top,
      behavior: "instant",
    });
  }, []);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const board = boardRef.current;
    if (!canvas || !board) return;
    function update() {
      if (!canvas?.clientWidth || !board) return;
      const phone = window.matchMedia("(max-width: 680px)").matches;
      if (focused) {
        setRoom((current) =>
          current?.width === canvas.clientWidth && current.vertical === phone
            ? current
            : { width: canvas.clientWidth, vertical: phone },
        );
      }
      // Desktop: shrink a drawing that is still wider than its card instead
      // of spilling out or scrolling sideways. Phones keep a contained scroll.
      const fit =
        !phone && boardWidth > canvas.clientWidth
          ? Math.max(canvas.clientWidth / boardWidth, 0.5)
          : 1;
      board.style.zoom = fit < 1 ? String(fit) : "";
      const horizontal = canvas.scrollWidth > canvas.clientWidth;
      const vertical = canvas.scrollHeight > canvas.clientHeight;
      setOverflow(horizontal ? (vertical ? "both" : "horizontal") : vertical ? "vertical" : null);
      if (marks) frameResources();
    }

    update();
    const observer = new ResizeObserver(update);
    observer.observe(canvas);
    observer.observe(board);
    return () => observer.disconnect();
  }, [boardWidth, focused, marks, frameResources]);

  const markOf = (id: string): DrawnMark => marks?.get(id) ?? "other";
  const boxMark = (box: FocusPlacedBox): DrawnMark => {
    const own = markOf(box.node.id);
    if (own === "attached") return own;
    if (box.folded.some((node) => marks?.get(node.id) === "attached")) return "contains-attached";
    if (own === "context" || box.folded.some((node) => marks?.get(node.id) === "context")) {
      return "context";
    }
    return "other";
  };
  const nodes: (ArchitectureNode & { x: number; y: number; width: number; height: number })[] =
    drawn
      ? drawn.boxes.map((box) => ({
          ...box.node,
          x: box.x,
          y: box.y,
          width: box.width,
          height: box.height,
        }))
      : layout.nodes.map((node) => ({ ...node, width: NODE_WIDTH, height: NODE_HEIGHT }));
  const boxes = new Map(drawn?.boxes.map((box) => [box.node.id, box]));
  const edges = drawn ? drawn.edges : layout.edges;
  const framedResources = overflow
    ? nodes.filter((node) => marks?.get(node.id) === "attached")
    : [];
  return (
    <div
      className="architecture-shell"
      data-review-map={preview ? undefined : ""}
      data-focus-map={focused ? (drawn?.vertical ? "vertical" : "horizontal") : undefined}
      style={{ "--review-map-board-width": `${boardWidth}px` } as CSSProperties}
    >
      {overflow ? (
        <p className="architecture-scroll-hint">
          {overflow === "horizontal"
            ? "Scroll sideways to see all lanes →"
            : overflow === "vertical"
              ? "Scroll down to see more resources ↓"
              : "Scroll sideways or down to see all resources ↘"}
        </p>
      ) : null}
      {framedResources.length > 1 && (
        <div
          className="architecture-resource-jumps"
          role="group"
          aria-label="Center a highlighted resource"
        >
          {framedResources.map((node) => (
            <button
              key={node.id}
              className="button secondary"
              type="button"
              onClick={() => frameResources(node.id)}
            >
              Center {resourceLabel(node)}
            </button>
          ))}
        </div>
      )}
      <div
        className="architecture-canvas"
        data-framing={marks ? "" : undefined}
        ref={canvasRef}
        role={overflow ? "region" : undefined}
        aria-label={overflow ? label : undefined}
        tabIndex={overflow ? 0 : undefined}
      >
        <div
          ref={boardRef}
          className="architecture-board"
          style={{ width: boardWidth, height: boardHeight }}
          data-selecting={preview && selectedId ? "true" : undefined}
          data-finding-map={marks ? "" : undefined}
          aria-hidden={marks ? true : undefined}
        >
          {!drawn &&
            layout.lanes.map(({ lane, x }) => (
              <span
                key={lane}
                className="architecture-lane-label"
                style={{ left: x, width: NODE_WIDTH }}
              >
                {laneLabels[lane]}
              </span>
            ))}
          {drawn?.zones.map((zone) => {
            const findings = zone.findings.filter((id) => !visible || visible.has(id)).length;
            const holds = zone.members.some((node) => marks?.get(node.id) === "attached");
            const zoneRisks = zone.members.map((node) => risks?.get(node.id));
            const zoneRisk = zoneRisks.includes("high")
              ? "high"
              : zoneRisks.includes("review")
                ? "review"
                : "none";
            return (
              <div
                key={zone.id}
                className="focus-zone"
                data-zone-id={zone.id}
                data-map-mark={
                  holds
                    ? "contains-attached"
                    : zone.members.some((node) => marks?.get(node.id) === "context")
                      ? "context"
                      : undefined
                }
                data-risk={risks ? zoneRisk : undefined}
                title={`Drawn as this zone: ${zone.members.map(resourceLabel).join(", ")}`}
                style={{ left: zone.x, top: zone.y, width: zone.width, height: zone.height }}
              >
                <span className="focus-zone-label">{zone.label}</span>
                {!marks && findings > 0 && (
                  <span className="focus-zone-count">
                    {findings}
                    <span className="sr-only">
                      {" "}
                      {findings === 1 ? "finding" : "findings"} on the network resources in this
                      zone
                    </span>
                  </span>
                )}
              </div>
            );
          })}
          <svg
            className="architecture-edges"
            width={boardWidth}
            height={boardHeight}
            aria-hidden="true"
          >
            <defs>
              <marker
                id={marker}
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 0 0 L 10 5 L 0 10 z" className="arrow-head" />
              </marker>
            </defs>
            {edges.map((edge) => (
              <path
                key={`${edge.from}->${edge.to}`}
                className={
                  preview && (edge.from === selectedId || edge.to === selectedId)
                    ? "architecture-edge active"
                    : "architecture-edge"
                }
                data-from={edge.from}
                data-to={edge.to}
                d={edge.path}
                markerEnd={`url(#${marker})`}
              />
            ))}
          </svg>
          {nodes.map((node) => {
            const count = counts?.get(node.id) ?? 0;
            const box = boxes.get(node.id);
            const mark = box ? boxMark(box) : markOf(node.id);
            const folded = box?.folded.length ? foldedName(box.folded, visible) : "";
            const common = {
              className: box ? "architecture-node focus-node" : "architecture-node",
              "data-lane": node.lane,
              "data-node-id": node.id,
              "data-risk": risks ? (risks.get(node.id) ?? "none") : undefined,
              "data-holds-selected":
                box && selectedId && box.folded.some(({ id }) => id === selectedId)
                  ? ""
                  : undefined,
              title: [node.module ? `${node.module}/${node.name}` : node.name, folded]
                .filter(Boolean)
                .join(" · uses "),
              style: { left: node.x, top: node.y, width: node.width, height: node.height },
            };
            const text = box ? <FocusNodeText box={box} /> : <NodeText node={node} />;
            if (!onSelect) {
              return (
                <div key={node.id} {...common} data-map-mark={mark}>
                  {text}
                </div>
              );
            }
            return (
              <button
                key={node.id}
                {...common}
                type="button"
                data-dim={
                  preview &&
                  selectedId &&
                  selectedId !== node.id &&
                  !layout.edges.some(
                    ({ from, to }) =>
                      (from === selectedId && to === node.id) ||
                      (to === selectedId && from === node.id),
                  )
                    ? "true"
                    : undefined
                }
                aria-pressed={selectedId === node.id}
                aria-label={`${resourceLabel(node)}, ${findingCount(preview ? node.findings.length : count)}${
                  folded ? `; uses ${folded}` : ""
                }`}
                onClick={() => onSelect(node.id)}
              >
                {text}
                {preview && node.findings.length > 0 && (
                  <span className="architecture-badge severity-unknown" aria-hidden="true">
                    {node.findings.length}
                  </span>
                )}
                {!preview && (
                  <span
                    className="architecture-node-count"
                    data-has-findings={count > 0}
                    aria-hidden={box ? true : undefined}
                  >
                    {box ? count || "" : findingCount(count)}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>
      <div className="diagram-legend" aria-label="Diagram legend">
        {risks && !marks && drawn && (
          <>
            <span>
              <b className="legend-dot" data-risk="high" aria-hidden="true" />
              High risk
            </span>
            <span>
              <b className="legend-dot" data-risk="review" aria-hidden="true" />
              Needs review
            </span>
            <span>
              <b className="legend-dot" data-risk="none" aria-hidden="true" />
              No findings shown
            </span>
          </>
        )}
        {marks && (
          <span>Solid outline: finding location · Dashed outline: directly linked resource</span>
        )}
        {drawn && drawn.zones.length > 0 && <span>Dashed box: VPC network zone</span>}
        <span>Arrow: a reference in the code</span>
        {focus && (
          <button
            className="button secondary focus-toggle"
            type="button"
            aria-pressed={showAll}
            onClick={() => setShowAll((current) => !current)}
          >
            {showAll ? "Show the focused map" : `Show all ${focus.total} resources`}
          </button>
        )}
      </div>
      {focused && focus && (
        <p className="focus-note">
          Focused map: {focus.boxes.length} of {focus.total} resources drawn as boxes. Network
          plumbing is drawn as a zone and security groups or key pairs are listed on the resource
          that uses them.
          {focus.total > focus.shown &&
            ` ${focus.total - focus.shown} without findings or a direct link to one ${
              focus.total - focus.shown === 1 ? "is" : "are"
            } left out.`}
        </p>
      )}
    </div>
  );
});

function NodeDetails({
  node,
  layout,
  focus,
  onSelect,
}: {
  node: PlacedNode;
  layout: ArchitectureLayout;
  focus?: FocusedArchitecture | null;
  onSelect?: (id: string) => void;
}) {
  const shownAs = focus?.representation.get(node.id);
  const folded = focus?.boxes.find((box) => box.node.id === node.id)?.folded ?? [];
  const hosts =
    shownAs?.kind === "folded"
      ? layout.nodes.filter((item) => shownAs.hostIds.includes(item.id))
      : [];
  const zone =
    shownAs?.kind === "zone" ? focus?.zones.find((item) => item.id === shownAs.zoneId) : undefined;
  const neighbors = new Set(
    layout.edges.flatMap(({ from, to }) =>
      from === node.id ? [to] : to === node.id ? [from] : [],
    ),
  );
  return (
    <>
      <h3>
        {node.label} · {node.name}
        {copiesLabel(node.copies) && <em> {copiesLabel(node.copies)}</em>}
      </h3>
      {node.module && <p className="architecture-meta">Module: {node.module}</p>}
      {node.details.length > 0 && (
        <p className="architecture-meta">Configured by: {node.details.join(", ")}</p>
      )}
      {neighbors.size > 0 && (
        <p className="architecture-meta">
          Linked to:{" "}
          {layout.nodes
            .filter((item) => neighbors.has(item.id))
            .map(resourceLabel)
            .join(", ")}
        </p>
      )}
      {hosts.length > 0 && (
        <p className="architecture-meta">
          On the focused map: listed on {hosts.map(resourceLabel).join(", ")}.
        </p>
      )}
      {zone && (
        <p className="architecture-meta">On the focused map: part of the zone {zone.label}.</p>
      )}
      {folded.length > 0 && onSelect && (
        <div className="architecture-folded">
          <p className="architecture-meta">Listed on this box in the focused map:</p>
          <ul>
            {folded.map((item) => (
              <li key={item.id}>
                <button
                  className="button secondary"
                  type="button"
                  onClick={() => onSelect(item.id)}
                >
                  {resourceLabel(item)}, {findingCount(item.findings.length)}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

function FindingButtons({
  ids,
  byId,
  onOpenFinding,
}: {
  ids: readonly string[];
  byId: Map<string, ReportFinding>;
  onOpenFinding: (findingId: string) => void;
}) {
  const listed = [...new Set(ids)]
    .map((id) => byId.get(id))
    .filter((finding): finding is ReportFinding => finding !== undefined)
    .sort(compareAssessments);
  return (
    <ul className="architecture-finding-list">
      {listed.map((finding) => (
        <li key={finding.record.finding_id}>
          <button type="button" onClick={() => onOpenFinding(finding.record.finding_id)}>
            <AssessmentTag finding={finding} />
            <span className="architecture-finding-text">{finding.record.finding}</span>
            <span className="architecture-finding-open">
              Open {formatFindingId(finding.record.finding_id)} ↑
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

interface ArchitectureViewProps {
  graph: ArchitectureGraph;
  layout: ArchitectureLayout;
  map: ReturnType<typeof selectReview>["map"];
  findings: readonly ReportFinding[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onViewFindings?: (origin: HTMLButtonElement) => void;
  onOpenFinding: (findingId: string) => void;
}

export function ArchitectureView({
  graph,
  layout,
  map,
  findings,
  selectedId,
  onSelect,
  onViewFindings,
  onOpenFinding,
}: ArchitectureViewProps) {
  const byId = useMemo(
    () => new Map(findings.map((finding) => [finding.record.finding_id, finding])),
    [findings],
  );
  const selected = layout.nodes.find((node) => node.id === selectedId);
  const outside = graph.account_findings.filter((id) => byId.has(id));
  const focus = reviewArchitectureFocus(graph);
  const visible = useMemo(() => new Set(byId.keys()), [byId]);
  const risks = useMemo(() => {
    const map = new Map<string, NodeRisk>();
    for (const node of layout.nodes) {
      const shown = node.findings.flatMap((id) => byId.get(id) ?? []);
      if (shown.length === 0) continue;
      map.set(
        node.id,
        shown.some((finding) => {
          const { severity } = assessmentFor(finding);
          return severity === "critical" || severity === "high";
        })
          ? "high"
          : "review",
      );
    }
    return map;
  }, [layout, byId]);
  return (
    <section
      className="report-section"
      id="architecture-impact"
      aria-labelledby="architecture-heading"
    >
      <div className="section-heading-row">
        <div>
          <span className="section-kicker">System context</span>
          <h2 id="architecture-heading">Architecture</h2>
          <p>
            {onViewFindings
              ? "Select a resource to filter the findings list above."
              : "Select a resource to see the findings linked to it."}
          </p>
        </div>
        <span className="concept-label">{layout.nodes.length} resources</span>
      </div>
      <p className="architecture-placement">
        {map.placed} of {map.total} findings are placed on the map ({map.nodeFindingLinks}{" "}
        {map.nodeFindingLinks === 1 ? "link" : "links"}). {map.unplaced}{" "}
        {map.unplaced === 1 ? "is" : "are"} not placed.
      </p>
      <ArchitectureDrawing
        layout={layout}
        focus={focus}
        label="Architecture overview diagram"
        selectedId={selectedId}
        onSelect={onSelect}
        counts={map.visibleFindingCountByNode}
        risks={risks}
        visible={visible}
      />
      <div className="architecture-panel">
        {selected ? (
          <>
            <NodeDetails node={selected} layout={layout} focus={focus} onSelect={onSelect} />
            {selected.findings.some((id) => byId.has(id)) ? (
              <FindingButtons ids={selected.findings} byId={byId} onOpenFinding={onOpenFinding} />
            ) : (
              <p className="architecture-meta">No findings shown for this resource.</p>
            )}
            {onViewFindings && (
              <button
                className="button secondary architecture-list-jump"
                type="button"
                onClick={(event) => onViewFindings(event.currentTarget)}
              >
                View filtered findings ↑
              </button>
            )}
          </>
        ) : (
          <p className="architecture-meta">
            Select a resource to see its configuration and findings.
          </p>
        )}
      </div>
      {outside.length > 0 && (
        <div className="architecture-account">
          <h3>Findings outside the diagram</h3>
          <p className="architecture-meta">
            Findings about omitted resources, modules without exact resource attribution, missing
            configuration, or the design as a whole.
          </p>
          <FindingButtons ids={outside} byId={byId} onOpenFinding={onOpenFinding} />
        </div>
      )}
      <p className="review-boundary">
        <strong>How this is drawn:</strong> straight from the submitted Terraform, without a model.
        Settings resources (a bucket&rsquo;s encryption block, a policy attachment) are folded into
        the resource they configure. Links are references in the code, not observed traffic.
        {graph.truncated && " This diagram shows the first 60 resources only."}
      </p>
    </section>
  );
}

const placementReasons: Record<UnplacedFindingScope, string> = {
  module: "The finding identifies a module without naming a specific resource.",
  "resource-not-shown": "The resource it identifies is outside the resources shown here.",
  "unresolved-or-design": "The report does not tie the finding to a specific resource.",
  "whole-account": "The report identifies this as a whole-account finding.",
};

export function FindingArchitecture({
  layout,
  placement,
  heading = "Location of this finding",
  headingLevel: Heading = "h4",
  draw = true,
  onOpenFullMap,
}: {
  layout: ArchitectureLayout | null;
  placement: FindingPlacement;
  heading?: string;
  headingLevel?: "h4" | "h5";
  draw?: boolean;
  onOpenFullMap?: (nodeId: string) => void;
}) {
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const marks = useMemo(() => {
    if (placement.kind !== "placed") return undefined;
    const map = new Map<string, NodeMark>();
    for (const nodeId of placement.contextNodeIds) map.set(nodeId, "context");
    for (const nodeId of placement.attachedNodeIds) map.set(nodeId, "attached");
    return map;
  }, [placement]);
  const attached = layout?.nodes.filter((node) => marks?.get(node.id) === "attached") ?? [];
  const focus = layout ? reviewArchitectureFocus(layout) : null;
  // Say where a highlighted resource went when the focused map folds it.
  const foldedNotes = attached.flatMap((node) => {
    const shownAs = focus?.representation.get(node.id);
    if (shownAs?.kind === "folded") {
      const hosts = layout!.nodes.filter((item) => shownAs.hostIds.includes(item.id));
      return [`${resourceLabel(node)} is listed on ${hosts.map(resourceLabel).join(" and ")}`];
    }
    if (shownAs?.kind === "zone") {
      const zone = focus!.zones.find((item) => item.id === shownAs.zoneId)!;
      return [`${resourceLabel(node)} is part of the zone ${zone.label}`];
    }
    return [];
  });

  return (
    <section className="finding-architecture" aria-labelledby={`${id}-heading`}>
      <Heading id={`${id}-heading`}>{heading}</Heading>
      {layout && placement.kind === "placed" && attached.length > 0 ? (
        <>
          <p className="architecture-placement">
            <strong>Highlighted resources:</strong> {attached.map(resourceLabel).join("; ")}
          </p>
          {draw && foldedNotes.length > 0 && (
            <p className="architecture-meta">On the focused map: {foldedNotes.join("; ")}.</p>
          )}
          {draw && (
            <>
              <button
                className="button secondary finding-map-toggle"
                type="button"
                aria-expanded={expanded}
                aria-controls={`${id}-drawing`}
                onClick={() => setExpanded((current) => !current)}
              >
                {expanded ? "Hide map" : "Show on map"}
              </button>
              <div className="finding-map-content" id={`${id}-drawing`} data-expanded={expanded}>
                <ArchitectureDrawing
                  layout={layout}
                  focus={focus}
                  label="Finding location diagram"
                  marks={marks}
                />
              </div>
              {onOpenFullMap && (
                <button
                  className="text-button finding-full-map"
                  type="button"
                  onClick={() => onOpenFullMap(attached[0].id)}
                >
                  Open the full architecture map
                </button>
              )}
            </>
          )}
        </>
      ) : (
        <p className="architecture-placement">
          <strong>Not placed on the map.</strong>{" "}
          {!layout
            ? "This review does not include an architecture map."
            : placement.kind === "not-placed" &&
              placement.scope &&
              placementReasons[placement.scope]}
        </p>
      )}
    </section>
  );
}

export function ArchitecturePreview({
  graph,
  showDetails = true,
}: {
  graph: ArchitectureGraph;
  showDetails?: boolean;
}) {
  const layout = reviewArchitectureLayout(graph);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const onSelect = useCallback(
    (id: string) => setSelectedId((current) => (current === id ? null : id)),
    [],
  );
  const selected = layout.nodes.find((node) => node.id === selectedId);
  return (
    <section className="report-section" aria-label="Architecture diagram">
      <ArchitectureDrawing
        layout={layout}
        label="Scrollable architecture diagram"
        selectedId={selectedId}
        onSelect={onSelect}
        preview
      />
      {showDetails && (
        <>
          <div className="architecture-panel" aria-live="polite">
            {selected ? (
              <NodeDetails node={selected} layout={layout} />
            ) : (
              <p className="architecture-meta">
                Select a resource to see how it&apos;s configured and what it links to.
              </p>
            )}
          </div>
          <p className="review-boundary">
            <strong>How this is drawn:</strong> straight from the submitted Terraform, without a
            model. Settings resources (a bucket&rsquo;s encryption block, a policy attachment) are
            folded into the resource they configure. Links are references in the code, not observed
            traffic.
            {graph.truncated && " This diagram shows the first 60 resources only."}
          </p>
        </>
      )}
    </section>
  );
}
