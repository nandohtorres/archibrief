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
  reviewArchitectureLayout,
  type ArchitectureGraph,
  type ArchitectureLayout,
  type PlacedNode,
  type UnplacedFindingScope,
} from "@/lib/architecture";
import { compareAssessments } from "@/lib/assessment";
import type { ReportFinding } from "@/lib/contracts";
import type { FindingPlacement, selectReview } from "@/lib/review-selection";
import { formatFindingId } from "@/lib/workflow";
import { AssessmentTag } from "./assessment-tag";

type NodeMark = "attached" | "context" | "other";

function copiesLabel(copies: PlacedNode["copies"]): string | null {
  if (copies === undefined) return null;
  return typeof copies === "number" ? `×${copies}` : "× several";
}

function resourceLabel(node: PlacedNode): string {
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

interface DrawingProps {
  layout: ArchitectureLayout;
  label?: string;
  selectedId?: string | null;
  onSelect?: (id: string) => void;
  counts?: ReadonlyMap<string, number>;
  marks?: ReadonlyMap<string, NodeMark>;
  preview?: boolean;
}

// Keep both report views on the same geometry, including the original
// reference paths. A finding changes only the emphasis on resource boxes.
const ArchitectureDrawing = memo(function ArchitectureDrawing({
  layout,
  label,
  selectedId,
  onSelect,
  counts,
  marks,
  preview = false,
}: DrawingProps) {
  const marker = useId();
  const canvasRef = useRef<HTMLDivElement>(null);
  const boardRef = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState<"horizontal" | "vertical" | "both" | null>(null);
  const frameResources = useCallback((nodeId?: string) => {
    const canvas = canvasRef.current;
    const board = boardRef.current;
    if (!canvas || !board || !canvas.clientWidth) return;
    const attached = [...board.querySelectorAll<HTMLElement>('[data-map-mark="attached"]')];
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
      // Desktop: shrink the drawing to fit its card instead of spilling out
      // or scrolling sideways (step 8). Phones keep a contained scroll.
      const fit =
        window.matchMedia("(min-width: 681px)").matches && layout.width > canvas.clientWidth
          ? Math.max(canvas.clientWidth / layout.width, 0.5)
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
  }, [layout, marks, frameResources]);

  const framedResources = overflow
    ? layout.nodes.filter((node) => marks?.get(node.id) === "attached")
    : [];
  return (
    <div
      className="architecture-shell"
      data-review-map={preview ? undefined : ""}
      style={{ "--review-map-board-width": `${layout.width}px` } as CSSProperties}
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
          style={{ width: layout.width, height: layout.height }}
          data-selecting={preview && selectedId ? "true" : undefined}
          data-finding-map={marks ? "" : undefined}
          aria-hidden={marks ? true : undefined}
        >
          {layout.lanes.map(({ lane, x }) => (
            <span
              key={lane}
              className="architecture-lane-label"
              style={{ left: x, width: NODE_WIDTH }}
            >
              {laneLabels[lane]}
            </span>
          ))}
          <svg
            className="architecture-edges"
            width={layout.width}
            height={layout.height}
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
            {layout.edges.map((edge) => (
              <path
                key={`${edge.from}->${edge.to}`}
                className={
                  preview && (edge.from === selectedId || edge.to === selectedId)
                    ? "architecture-edge active"
                    : "architecture-edge"
                }
                d={edge.path}
                markerEnd={`url(#${marker})`}
              />
            ))}
          </svg>
          {layout.nodes.map((node) => {
            const count = counts?.get(node.id) ?? 0;
            const common = {
              className: "architecture-node",
              "data-lane": node.lane,
              "data-node-id": node.id,
              title: node.module ? `${node.module}/${node.name}` : node.name,
              style: { left: node.x, top: node.y, width: NODE_WIDTH, height: NODE_HEIGHT },
            };
            if (!onSelect) {
              return (
                <div key={node.id} {...common} data-map-mark={marks?.get(node.id) ?? "other"}>
                  <NodeText node={node} />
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
                aria-label={`${resourceLabel(node)}, ${findingCount(preview ? node.findings.length : count)}`}
                onClick={() => onSelect(node.id)}
              >
                <NodeText node={node} />
                {preview && node.findings.length > 0 && (
                  <span className="architecture-badge severity-unknown" aria-hidden="true">
                    {node.findings.length}
                  </span>
                )}
                {!preview && (
                  <span className="architecture-node-count" data-has-findings={count > 0}>
                    {findingCount(count)}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>
      <div className="diagram-legend" aria-label="Diagram legend">
        {marks && (
          <span>Solid outline: finding location · Dashed outline: directly linked resource</span>
        )}
        <span>Arrow: one resource references the other in the code</span>
      </div>
    </div>
  );
});

function NodeDetails({ node, layout }: { node: PlacedNode; layout: ArchitectureLayout }) {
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
        label="Architecture overview diagram"
        selectedId={selectedId}
        onSelect={onSelect}
        counts={map.visibleFindingCountByNode}
      />
      <div className="architecture-panel">
        {selected ? (
          <>
            <NodeDetails node={selected} layout={layout} />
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
}: {
  layout: ArchitectureLayout | null;
  placement: FindingPlacement;
  heading?: string;
  headingLevel?: "h4" | "h5";
  draw?: boolean;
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

  return (
    <section className="finding-architecture" aria-labelledby={`${id}-heading`}>
      <Heading id={`${id}-heading`}>{heading}</Heading>
      {layout && placement.kind === "placed" && attached.length > 0 ? (
        <>
          <p className="architecture-placement">
            <strong>Highlighted resources:</strong> {attached.map(resourceLabel).join("; ")}
          </p>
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
                  label="Finding location diagram"
                  marks={marks}
                />
              </div>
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

export function ArchitecturePreview({ graph }: { graph: ArchitectureGraph }) {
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
        <strong>How this is drawn:</strong> straight from the submitted Terraform, without a model.
        Settings resources (a bucket&rsquo;s encryption block, a policy attachment) are folded into
        the resource they configure. Links are references in the code, not observed traffic.
        {graph.truncated && " This diagram shows the first 60 resources only."}
      </p>
    </section>
  );
}
