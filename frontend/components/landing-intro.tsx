"use client";

import { useState, type ReactNode } from "react";
import type { ArchitectureGraph } from "@/lib/architecture";
import { assessmentFor } from "@/lib/assessment";
import type { ReportFinding } from "@/lib/contracts";
import { FEATURED_DEMO_HREF } from "@/lib/demos";
import {
  briefCardFor,
  briefCardSections,
  cardTitle,
  TIER_LABELS,
  TIER_LEGEND,
} from "@/lib/stakeholder-brief";
import { confidenceLabel } from "@/lib/workflow";
import { FindingAssessmentLabels } from "./assessment-tag";
import { ArchitecturePreview } from "./architecture-view";
import { ReviewSteps } from "./live-progress-step";

export interface LandingExample {
  finding: ReportFinding;
  graph: ArchitectureGraph;
}

interface LandingIntroProps {
  example: LandingExample;
  sampleLoading: boolean;
  onOpenSample: () => void;
  demos: ReactNode;
}

export function LandingIntro({ example, sampleLoading, onOpenSample, demos }: LandingIntroProps) {
  // One example card with a reader switch, instead of two stacked cards (step 8).
  const [reader, setReader] = useState<"engineer" | "stakeholder">("engineer");
  const { finding, graph } = example;
  const { record } = finding;
  const brief = briefCardFor(finding);
  const [risk, approval] = briefCardSections(brief);

  return (
    <div className="landing redesign-landing">
      <div className="landing-hero review-grid-surface">
        <span className="landing-kicker">AWS Terraform reviews</span>
        <h1 id="landing-heading">
          See your AWS architecture the way an attacker would, then fix it with evidence.
        </h1>
        <p className="landing-lede">
          ArchiBrief reads your Terraform and workload brief. Engineers get the code and evidence
          behind each finding. The people who approve the work get the same findings in plain
          language.
        </p>
        <div className="landing-actions">
          <a className="button primary" href="#submit">
            Submit your own Terraform
          </a>
          <a
            className="landing-demo-link"
            href={FEATURED_DEMO_HREF}
            aria-disabled={sampleLoading || undefined}
            onClick={(event) => {
              if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              if (!sampleLoading) onOpenSample();
            }}
          >
            {sampleLoading ? "Loading review…" : "See a demo review"}{" "}
            <span aria-hidden="true">→</span>
          </a>
        </div>
      </div>

      <section className="landing-section" id="readers" aria-labelledby="readers-heading">
        <div className="landing-section-head">
          <h2 id="readers-heading">Built for both sides of the approval</h2>
          <p>Every hour a fix waits for approval is an hour the system stays exposed.</p>
        </div>
        <ul className="landing-readers">
          <li>
            <strong>The engineer who fixes it</strong>
            <p>Review the evidence, the proposed fix and the confidence behind each finding.</p>
          </li>
          <li>
            <strong>The person who approves the work</strong>
            <p>Read what could happen, what work is proposed and what would still be exposed.</p>
          </li>
        </ul>
      </section>

      <section className="landing-section" aria-labelledby="example-heading">
        <div className="landing-section-head">
          <h2 id="example-heading">One finding, two readers</h2>
          <p>An EC2 finding from the saved 2019 bank breach demo.</p>
        </div>
        <div className="reader-switch-row">
          <div className="report-view-switch" role="group" aria-label="Reader">
            <button
              type="button"
              aria-pressed={reader === "engineer"}
              onClick={() => setReader("engineer")}
            >
              Engineer
            </button>
            <button
              type="button"
              aria-pressed={reader === "stakeholder"}
              onClick={() => setReader("stakeholder")}
            >
              Stakeholder
            </button>
          </div>
        </div>
        <div className="landing-example" data-finding-id={record.finding_id}>
          {reader === "engineer" ? (
            <article className="landing-example-card">
              <header className="landing-example-head">
                <span className="landing-label">Engineer</span>
                <h3>{record.finding}</h3>
                <div className="finding-tags">
                  <FindingAssessmentLabels assessment={assessmentFor(finding)} />
                </div>
              </header>
              <dl className="landing-example-fields">
                <div>
                  <dt>Risk and impact</dt>
                  <dd>{record.risk_impact}</dd>
                </div>
                <div className="field-evidence">
                  <dt>Observed evidence</dt>
                  <dd>{record.evidence}</dd>
                </div>
                <div>
                  <dt>Recommendation</dt>
                  <dd>{record.recommendation}</dd>
                </div>
                <div>
                  <dt>Evidence confidence</dt>
                  <dd>{confidenceLabel(record.confidence)}</dd>
                </div>
              </dl>
            </article>
          ) : (
            <article className="landing-example-card">
              <header className="landing-example-head">
                <span className="landing-label">Stakeholder</span>
                <h3>{cardTitle(brief)}</h3>
              </header>
              <div className="landing-example-risk">
                <p>{risk.text}</p>
                {risk.analogy && (
                  <div className="plain-terms">
                    <strong>In farm terms</strong>
                    <p>{risk.analogy}</p>
                  </div>
                )}
              </div>
              <dl className="landing-example-fields">
                <div>
                  <dt>{approval.heading}</dt>
                  <dd>{approval.work}</dd>
                </div>
                <div>
                  <dt>Typical commitment</dt>
                  <dd>
                    <strong>{approval.tier ? TIER_LABELS[approval.tier] : "Unclassified"}</strong>
                    <p>{approval.explanation}</p>
                    <small>{TIER_LEGEND}</small>
                  </dd>
                </div>
              </dl>
            </article>
          )}
          <a className="landing-demo-link" href={FEATURED_DEMO_HREF}>
            Open the saved bank demo →
          </a>
        </div>
      </section>

      <section className="landing-section landing-map" aria-labelledby="landing-map-heading">
        <div className="landing-section-head">
          <h2 id="landing-map-heading">Architecture drawn from the code</h2>
          <p>Explore the resources and Terraform references in the same saved bank demo.</p>
        </div>
        <ArchitecturePreview graph={graph} />
      </section>

      <section className="landing-section" id="how" aria-labelledby="how-heading">
        <div className="landing-section-head">
          <h2 id="how-heading">What happens to your Terraform</h2>
          <p>The seven steps shown as a review runs.</p>
        </div>
        <ReviewSteps />
      </section>

      <section className="landing-section" id="samples" aria-labelledby="samples-heading">
        <div className="landing-section-head">
          <h2 id="samples-heading">Saved reviews of public AWS code</h2>
          <p>Open a finished review with its source, licence and reviewer notes.</p>
        </div>
        {demos}
      </section>
    </div>
  );
}

export function LandingClosing() {
  return (
    <div className="landing redesign-landing">
      <section className="landing-section" id="limits" aria-labelledby="checks-heading">
        <div className="landing-section-head">
          <h2 id="checks-heading">Review scope</h2>
        </div>
        <div className="landing-scope">
          <p>
            ArchiBrief checks submitted files for public exposure, permissions, encryption,
            recovery, availability and audit logging using Trivy and its own rules.
          </p>
          <p>
            It never connects to your AWS account. Organization-level controls and unsubmitted
            modules are outside the review. The report supports decisions about what to fix and does
            not provide an audit or certification.
          </p>
        </div>
      </section>
    </div>
  );
}
