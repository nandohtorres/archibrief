# ArchiBrief: current status

Updated 2026-12-03. The live site runs `master` at 2e2379d (PR #75); its
public build stamp is [archibrief.dev/build-info.json](https://archibrief.dev/build-info.json).

## What is live

| Part | Release | Notes |
| --- | --- | --- |
| Stakeholder Brief | PR #67 (8c90443) | Severity-first cards: Risk, Work proposed, Helps prevent, Still exposed. Commitment tiers (Light, Moderate, Major, Needs scoping), not dollar estimates. |
| First accuracy repairs | PR #68 (613ab0c) | Resource-relationship facts for the rule engine and model, plus checks that drop known unsafe fix advice (for example, a dead-letter queue on a synchronously invoked Lambda). |
| Five deterministic rules | PR #69 (9483635), `rule_engine@2026-11-16a` | API Gateway routes with no authorization (health paths exempt), unconditional public SQS/SNS publishing, AWS-managed AdministratorAccess attachments, CloudFront `allow-all` viewer protocol, literal database passwords (the value is never shown). Each has a Stakeholder Brief card. |
| Review-size and cost admission | PR #71 (0780ce6) | Token counts and cost checks before paid screening, retrieval and generation. A submission with more than 50 resource declarations is refused before any model call ([ADR-0061](adr/0061-small-workload-accuracy-pilot.md)). |
| Every checked claim stays visible | PR #72 (22ccab9) | Each check sorts claims into the main findings, **Disproved** (with the contradicting fact or passage) or **Unable to verify** (with the reason). Nothing is deleted; a fix that fails a safety check is withheld. If token counting is unavailable, the review falls back to a labeled rules-only report. One Download menu (HTML or JSON report). |
| Stakeholder Brief wording | PR #75 (2e2379d) | Broad IAM permission cards use a skeleton-key analogy. |

## Measured accuracy

R1 measured PR #68 on eight reviews: five development cases and three held-out
cases whose answer keys were not seen while building. Development and held-out
results are separate cohorts and are not pooled.

| Measure | Earlier result | R1 |
| --- | --- | --- |
| Development Critical/High caught | 31/31 (P1 baseline) | 28/31 |
| Development all-severity recall | 97.5% | 82.5% (33/40) |
| Development false claims per review | 5.2 | 3.2 |
| Development unsafe fixes per review | 1.0 | 0 |
| Held-out Critical/High caught | 10/12 (R0) | 8/12 |
| Held-out false claims per review | 2.0 | 1.67 |
| Held-out unsafe fixes per review | 0 | 0 |

R1 ran eight reviews with none failing, at $0.96 total model cost (model calls
only, not the full AWS bill).

Wrong claims and unsafe fixes went down; recall also went down. Most of the
development loss came from one review where the model returned a single finding.
The held-out issues that were lost had been caught only by the model, never by a
rule, while every rule-covered held-out issue was caught in both rounds. That is
why PR #69 added narrow rules for explicit settings. PRs #69 to #75 have unit
and browser tests but no new accuracy measurement yet.

## Built but switched off

- **Independent verifier (second model pass).** Checks each model finding
  against its cited AWS passage and the declared configuration
  ([ADR-0063](adr/0063-bounded-finding-verification.md)). PR #73 switched it on
  for a live trial. It never ran, because Bedrock's strict tool mode rejected
  three schema keywords. PR #74 fixed the schema and added logging. The
  verifier then ran (about 12k input tokens, 14 s), but 3 of 4 verdicts failed
  validation, so it was switched off again.

It is switched on only after its verdicts pass validation and a paired
evaluation shows no lost Critical/High catches, no fabricated citations, no
unsafe fixes kept and cost within the per-review budget.

## Known open items

- The pre-run cost envelope prices the first model call at 12,288 output
  tokens. With the verifier on, that call is capped at 8,192, so the envelope
  should use the lower number (found by the #74 logs).
- PRs #69 to #75 have not been re-measured against the answer keys.

## Further reading

- [Evaluation evidence](evaluation.md): published measurements and their limits.
- [Release status](release-readiness.md): what is deployed and how.
- [Architecture](architecture.md): the review pipeline and Stakeholder Brief.
- [Decision records](adr/README.md) and [project history](project-history.md).
