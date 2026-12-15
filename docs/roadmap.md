# ArchiBrief roadmap

What's being built now, what comes next, and ideas for later. It's updated with every release. There are no promised dates: items move between columns as they're decided, built and measured.

- **Now:** being built or reviewed.
- **Next:** decided and specced, starting after Now.
- **Later:** ideas worth doing that aren't decided yet.

How things get decided: each change gets an [architecture decision record](adr/), is checked against the [feature map](feature-map.md) so nothing is lost, and ships only after review. Accuracy claims are only made from [measured rounds](evaluation.md).

## Now

| Item | Why | Status | Record |
| --- | --- | --- | --- |
| **Site redesign v17** | One nav bar and footer on every page; a compact verdict; a findings workspace that works the same on phone and desktop; nothing clipped from 320px to 1440px wide. | Design approved; building in six small releases | ADR-0069 |
| **Structured pipeline logging** | Every pipeline step logs its start and end with the review ID, so a stalled or failed review can be traced quickly. | Built (PR #112); in review | [ADR-0068](adr/) |
| **Feature map** | One list of every live, switched-off, in-progress and dropped feature, checked in CI, so a redesign can't silently drop one. | Being updated to the current release (PR #84) | [feature map](feature-map.md) |
| **Show the AWS guidance used** | The site states which AWS documents the reviews cite and when they were retrieved. | Planned for the footer and a Sources page | — |

## Next: accuracy

The goal is fewer wrong statements about the submitted configuration, without missing more real problems. In the last measured round (R2, 2026-12-10), 29 of 31 known Critical/High issues were caught on the development cases, with 0 unsafe fixes, but about 2.6 false claims per review ([evaluation](evaluation.md)). The main lesson: a quote from AWS guidance can't prove a claim about your Terraform. Only checking the claim against the parsed configuration can.

Each step below is first tested for free by replaying saved review results. Paid evaluation runs are capped and approved one at a time.

1. **Fresh held-out cases.** Set aside new test cases before tuning starts, and look at them only at the end.
2. **Checkable claims.** Turn each claim into a test run against the parsed configuration (a specific resource and setting), and generate the verified wording from the result. A detection the code proves stays in the report even if its quote or its suggested fix fails a check.
3. **Relevance gate.** Tag the AWS guidance passages by service, resource type and topic, and measure in shadow mode whether an on-topic passage was available and chosen.
4. **Targeted retrieval.** Add the missing topic searches (route tables, Lambda function URLs, API Gateway routes, EBS volumes), plus lookups driven by the scanner's findings.
5. **Quote re-anchoring.** Match a model's slightly-off quote back to the exact passage, rule by rule, and only once steps 2 and 3 show it doesn't let more false claims through.
6. **Cleaner model input.** Stop escaping special characters (ligatures, curly quotes) in what the model reads; it caused most quote mismatches.
7. **A full measured round** on the new build plus the fresh held-out cases.

## Next: trust and operations

- **Finish the chat evaluation.** Run the seven untested trap classes, record which filter refused a question, and turn on the chat alarms.
- **Independent verifier (switched off).** A second model pass that checks each finding against its cited passage and the declared configuration ([ADR-0063](adr/0063-bounded-finding-verification.md)). It comes back only after its verdicts pass validation and a paired evaluation shows no lost Critical/High catches and costs within budget.

## Later

- **Refresh the AWS guidance corpus on a set schedule.** The six Well-Architected pillars in corpus v3 are the June and November 2024 editions, retrieved Sep 15, 2026; each refresh re-ingests, bumps the corpus version and is announced on the Sources page.
- **Broader Terraform coverage.** About 30 resource types currently reach the model without their settings ([Terraform coverage](terraform-coverage.md)).
- **Review straight from a GitHub repository**, as well as uploads (deferred in [ADR-0045](adr/0045-archive-path-direct-upload.md)).
- **More saved demo reviews** of real public infrastructure.
- **A newer-model comparison** (A/B on the same cases), chosen on measured accuracy and cost, not on the model's name.

## Recently shipped

- **2026-12-11:** Stakeholder comparisons use one everyday world (a hotel) throughout (#111).
- **2026-12-10:**
  - Results first on the review page, with a verdict box (#109).
  - One findings layout for both readers (#101, #102).
  - Proven detections are kept when only the suggested fix fails its safety check (#99).
  - Concurrent submissions recover without losing their upload (#100).
- **2026-12-09:**
  - Cost limits fail closed.
  - Terraform is screened for prompt attacks, and chat has cost reserves (#95).
  - Safer submission retry, with limits shown up front (#94).
  - Site redesign rounds (#88, #89, #96, #98).

The full history is in [project history](project-history.md) and [current status](current-status.md).
