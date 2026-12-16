# ArchiBrief: current status

Updated 2026-12-15 (resting state). The live frontend is 0614730 (PR #115),
deployed by CD after green CI. The live backend was applied from 2e9964f
(PR #112, structured step logging) on 2026-12-15: 17 Lambdas updated and four
log groups raised from 7 to 30 days' retention. The AgentCore runtime and the
Trivy layer were not rebuilt; the runtime still runs the build applied on
2026-12-10 from eee7d97 (PR #99). The public build stamp is
[archibrief.dev/build-info.json](https://archibrief.dev/build-info.json).

## What is live

| Part                                         | Release                                     | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------- | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stakeholder Brief                            | PR #67 (8c90443)                            | Severity-first cards: Risk, Work proposed, Helps prevent, Still exposed. Commitment tiers (Light, Moderate, Major, Needs scoping), not dollar estimates.                                                                                                                                                                                                                                                                                                                                      |
| First accuracy repairs                       | PR #68 (613ab0c)                            | Resource-relationship facts for the rule engine and model, plus checks that drop known unsafe fix advice (for example, a dead-letter queue on a synchronously invoked Lambda).                                                                                                                                                                                                                                                                                                                |
| Five deterministic rules                     | PR #69 (9483635), `rule_engine@2026-11-16a` | API Gateway routes with no authorization (health paths exempt), unconditional public SQS/SNS publishing, AWS-managed AdministratorAccess attachments, CloudFront `allow-all` viewer protocol, literal database passwords (the value is never shown). Each has a Stakeholder Brief card.                                                                                                                                                                                                       |
| Review-size and cost admission               | PR #71 (0780ce6)                            | Token counts and cost checks before paid screening, retrieval and generation. A submission with more than 50 resource declarations is refused before any model call ([ADR-0061](adr/0061-small-workload-accuracy-pilot.md)).                                                                                                                                                                                                                                                                  |
| Every checked claim stays visible            | PR #72 (22ccab9)                            | Each check sorts claims into the main findings, **Disproved** (with the contradicting fact or passage) or **Unable to verify** (with the reason). Nothing is deleted; a fix that fails a safety check is withheld. If token counting is unavailable, the review falls back to a labeled rules-only report. Download menu (HTML or JSON report), since replaced by separate buttons (PR #109).                                                                                                 |
| Stakeholder Brief wording                    | PR #75 (2e2379d)                            | Broad IAM permission cards use a skeleton-key analogy.                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Findings-first redesign                      | PR #88 (60c9736)                            | Site and review page lead with the findings. One architecture graph per review; each finding's card shows a focused map of the resources it is attached to, with "Show all N resources". Engineer/Stakeholder reader switch, honest "Step N of 7" progress, shared design tokens. Frontend only; the review engine is unchanged ([ADR-0064](adr/0064-review-page-and-site-redesign.md)).                                                                                                      |
| Redesign round 2                             | PR #89 (3f48acf)                            | Full-width top bar, one submit card, a "Read as" switch heading the findings; removed the "What we found" block and the Simple/Detailed toggle (engineer cards always show full detail).                                                                                                                                                                                                                                                                                                      |
| Safer submissions and stated limits          | PR #94 (5281df7), PR #100 (511a881)         | A refused or expired submit reserves a fresh upload instead of reusing a stale one; the 50-resource, file-size and brief limits are shown before upload and checked in the browser; readable error messages. Several tabs submitting at once retry short database conflicts instead of bouncing back to the form. Scanner output is capped at 200 results and 256 KiB, most severe first, with the number left out stated.                                                                    |
| Fail-closed cost limits and prompt screening | PR #95 (ae0a5cd), PR #97 (770ced5)          | Every paid step is refused before it starts if it could reach or pass a cap (per review, per visitor, site daily and monthly, chat), including across UTC midnight; a refund that can't be applied keeps the reservation. The submitted Terraform summary is screened for prompt attacks before the model reads it; a block gives a labeled rules-only report. #97 raised the per-review reserve to $0.45 and let the runtime read its spending counters, after #95 had refused live reviews. |
| Keep proven detections                       | PR #99 (eee7d97)                            | When a finding is backed by an explicit Terraform setting (Object Lock, EBS shrink, Lambda URL auth) but its proposed fix fails the safety check, the finding stays in the main list and only the fix is withheld.                                                                                                                                                                                                                                                                            |
| Review page rounds 3 and 4                   | PR #96 (1d75d62), PR #98 (da35fcc)          | Compact demo picker, one two-reader section, the review steps explained against the backend, an outlined selected finding, a highlighted Unable to verify section with an empty state, "Findings" heading with a compact reader switch, two chat starter questions and the model named.                                                                                                                                                                                                       |
| One findings layout for both readers         | PR #101 (e32ddfa), PR #102 (4d67d1e)        | On wide screens both readers show a fixed-height card: a scrolling list on the left and the open finding on the right, with a capped location map that links to the full architecture map. Engineer filters are one row of counted pills. On phones both readers show one finding at a time with a way back to the list ([ADR-0065](adr/0065-one-findings-layout-for-both-readers.md)).                                                                                                       |
| Header and New review button                 | PR #104 (16c5245) to PR #107 (ff3f7dd)      | The top bar keeps only New review, the theme toggle and Back to top. New review is a tonal button (accent tint, accent text, 8px corners, plus icon and label); on phone review pages a 44px plus-only square. Homepage hero moved up 16px onto the grid ([ADR-0066](adr/0066-uncluttered-header-and-tonal-new-review-button.md)).                                                                                                                                                            |
| Results-first review page                    | PR #108 (e3e6d06), PR #109 (7ea789e)        | "Read this review as" switch on its own above the Findings card. A verdict box with counts and a severity bar comes first: red outline when critical or high findings exist, otherwise "Nothing serious found" (never "safe"). Compact title card with the disclaimer under "About this demo". Separate HTML report, PDF (print) and JSON buttons replace the Download menu. Phones open on the findings list ([ADR-0067](adr/0067-results-first-review-page.md)).                            |
| Hotel comparisons                            | PR #111 (2ccdd11)                           | The Stakeholder Brief's comparisons use one everyday world (a hotel) throughout. |
| Feature map and roadmap                      | PR #84 (d628048), PR #116 (bf7d7a0)         | [Feature map](feature-map.md): every live, switched-off, building and dropped feature with its code and proof paths, checked in CI so a change can't silently lose one. [Roadmap](roadmap.md): now, next and later. |
| Structured step logging                      | PR #112 (2e9964f), PR #118 (213ff91)        | Every Lambda and review-worker stage writes one entry and one exit line with the review ID, outcome, reason code and duration, never customer content, kept 30 days. #118 fixed the saved "started, never finished" query, which had flagged four completed steps. Saved queries and pipeline alarms are off by default ([ADR-0068](adr/0068-structured-step-logging.md), [observability](observability.md)). |
| Frontend dependency update                   | PR #86 (548f837)                            | Minor and patch npm updates (Next.js 15.5.29, Playwright, Vitest and others). Frontend only; merged and deployed 2026-12-09 after green CI. Dependency updates #85 (GitHub Actions), #64 (soupsieve, dev only) and #59 (Terraform AWS provider) merged the same day; none changes runtime behavior. On 2026-12-15 #113 (npm: Turnstile widget 1.7.0, Playwright, Vite) and #115 (Python: boto3, langgraph 1.3, test tools) merged after green CI; #115's AgentCore runtime libraries take effect at the next runtime rebuild. #114 (Terraform AWS provider 6.75) stays open until the next plan.                                                                                                                                                                                          |

## Measured accuracy

Two scored rounds on the same eight slots: five development cases and three
held-out cases whose answer keys were not seen while building. Development and
held-out results are separate cohorts and are not pooled.

| Measure                             | Earlier result      | R1 (2026-11-16) | R2 (2026-12-10)     |
| ----------------------------------- | ------------------- | --------------- | ------------------- |
| Development Critical/High caught    | 31/31 (P1 baseline) | 28/31           | 29/31               |
| Development all-severity recall     | 97.5%               | 82.5% (33/40)   | 87.5% (35/40)       |
| Development false claims per review | 5.2                 | 3.2             | 2.6                 |
| Development unsafe fixes per review | 1.0                 | 0               | 0                   |
| Held-out Critical/High caught       | 10/12 (R0)          | 8/12            | 12/12               |
| Held-out all-severity recall        | 13/15 (R0)          | 11/15           | 15/15               |
| Held-out false claims per review    | 2.0                 | 1.67            | 1.67                |
| Held-out unsafe fixes per review    | 0                   | 0               | 0.33 (1 borderline) |

R1 measured PR #68 and ran eight reviews with none failing, at $0.96 total
model cost (model calls only). Wrong claims and unsafe fixes went down and
recall went down; the held-out issues R1 lost had been caught only by the
model, never by a rule, which is why PR #69 added narrow rules for explicit
settings.

R2 re-ran the same eight slots on the live build with the verifier off. Two
development slots (T3a, T1-full-a) ran on 770ced5 and the other six on eee7d97;
the only backend differences are PR #99 (which did not trigger in any R2 run)
and PR #100 (submission retries). Each slot is one run, and the judge is the
same model family as the reviewer.

What it shows:

- **Development improved a little.** Two more Critical/High issues caught than
  R1 and fewer false claims, still with no unsafe fixes, but recall is still
  below the P1 baseline of 31/31. Four development issues were detected and
  then moved to Unable to verify (three failed the quote check, one the
  fix-safety check); counting them would give 31/31.
- **Held-out caught everything, but that is not proof of generalisation.**
  Every extra held-out catch came from the PR #69 rules, which were written
  after R0 and R1 showed those exact misses. A fresh held-out set is needed to
  measure new Terraform.
- **Wrong claims remain.** Overconfident statements still appear in every
  development review, and one held-out fix (restricting an SNS publish
  permission in a way that would block direct SMS) is a borderline unsafe fix.
- **Top loss cause:** correct model detections moved to Unable to verify
  because the quoted AWS sentence did not match the retrieved passage.

## Built but switched off

- **Independent verifier (second model pass), shelved.** Checks each model
  finding against its cited AWS passage and the declared configuration
  ([ADR-0063](adr/0063-bounded-finding-verification.md)). Two live trials on
  2026-11-16:
  - PR #73 (4f8ff6a) switched it on for 8 reviews (5 development, 3
    held-out). The verifier never ran, because Bedrock's strict tool mode
    rejected three schema keywords. 74 model findings were attempted and 0
    accepted; 64 moved to Unable to verify, 48 of them because the check did
    not finish. Every main report was rules-only. This round measured an
    outage, not accuracy, and was not scored.
  - PR #74 fixed the schema and added logging. The verifier then ran (about
    12k input tokens, 14 s), but 3 of 4 verdicts failed validation, so it
    was switched off again: `verify_findings = false` in
    `infra/environments/dev/main.tf` (line 97).

It is switched on only after its verdicts pass validation and a paired
evaluation shows no lost Critical/High catches, no fabricated citations, no
unsafe fixes kept and cost within the per-review budget.

## Known open issues

As of 2026-12-15 on `master`. The retry, stated-limit and scanner-cap issues
listed on 2026-12-09 were fixed by PR #94 and PR #100.

- **Correct model findings can land in Unable to verify.** The most common
  cause in R2 is a quote that does not match the retrieved AWS passage exactly
  (`quote_not_in_chunk`); a rejected fix (`unsupported_remediation`) can also
  hold back a correct detection when the setting is not one of the three PR #99
  covers. The finding stays visible in Unable to verify, but it does not count
  as caught. Across the 8 R2 reviews, 16 findings were dropped this way; the
  model's quote often stitches several headings together or paraphrases the
  passage instead of copying it. Not fixed yet.
- **Chat is only partly measured and misses two gates.** A capped live run on
  2026-12-09 (about $0.22, [evaluation](evaluation.md#chat-evaluation-partial-2026-12-09))
  passed 9 of 10 trap cases (bar 0.95) and wrongly refused 1 of 8 benign
  questions (bar 0.05). Seven trap classes were not run, and the saved results
  don't record which filter refused the benign question. Chat alarms are off by
  default (`chat_alarms_enabled = false`, `infra/environments/dev/variables.tf`).
- **Verifier shelved.** See above. With it on, a failed or missing verifier
  call moves findings to Unable to verify instead of keeping them in the main
  list ([unverified findings](unverified-findings.md#additional-verification)).
- **Logging phase 2 is not done.** The AgentCore runtime's own log lines are
  not yet cleaned to the same rules or tagged with the review ID; that needs a
  runtime rebuild. The read-only log reader role isn't created yet, so Logs
  Insights needs the deploy role ([observability](observability.md)).
- **Review title card at tablet widths.** At about 850px wide the review's
  title card leaves an empty column on the left. It lays out correctly at
  1440px. The v17 redesign ([roadmap](roadmap.md)) replaces this card.

## Further reading

- [Evaluation evidence](evaluation.md): published measurements and their limits.
- [Release status](release-readiness.md): what is deployed and how.
- [Architecture](architecture.md): the review pipeline and Stakeholder Brief.
- [Observability](observability.md): step logs, saved queries and the read-only log reader.
- [Decision records](adr/README.md) and [project history](project-history.md).
