# ADR 0064: Review-Page and Site Redesign (Findings First, One Map, Shared Layout Rules)

**Status:** Accepted (shipped 2026-12-09 in PR #88, 60c9736; round-2 polish in PR #89, 3f48acf). The shipped design differs from the plan below in the ways listed under "Amendment (2026-12-09)". The comparison world was closed on 2026-12-11 (hotel; see "Amendment (2026-12-11)").

It extends ADR-0062: the Stakeholder Brief wording rules stay as they are.
The everyday-comparison world was closed on 2026-12-11: hotel, not farm
(see "Amendment (2026-12-11)").

## Context

The live site (`2e2379d`) shares the portfolio's large-serif look and the
same large-text-then-small-text pattern. Its review page puts summary
panels before the findings, and the layout is inconsistent: 40 text sizes,
36 spacing values and 3 font families, measured on 2026-12-07. Fernando
reviewed eight rounds of mockups. Codex reviewed the walkthrough
independently, and Claude built Codex's suggestions as their own version.
Fernando chose `v4-final`: Codex's fixes, plus Claude's headline, the
urgency line and the stakeholder card that leads with its comparison.

The mockups, comparison and review history are in the redesign record (outside the repo).

## Decision

1. **Own look, not the portfolio's.** IBM Plex Sans and Mono, no serif.
   - One type scale: ratio 1.2 from 16px.
   - One 8px spacing scale (8 · 16 · 24 · 40 · 64).
   - Two content widths: 1040px, and 640px for reading (1040 ÷ 1.618).
   - 44px phone tap targets.
   - These become tokens in `frontend/app/globals.css`. There is no second
     stylesheet.
2. **Homepage.**
   - A centered hero on a white grid: "See your AWS architecture the way an
     attacker would, then fix it with evidence."
   - "Built for both sides of the approval", led by the urgency line.
   - One EC2 finding shown for both readers, without the Summary/Evidence
     switch.
   - The architecture map, a numbered pipeline, and the demos as saved
     reviews.
3. **Review page leads with the findings.** In order:
   - a red-outlined findings banner with counts and **"Open recommended
     first action"**;
   - the findings list, one open at a time;
   - "Claims that didn't pass a check" (amber), with Disproved and Unable to
     verify kept apart;
   - the whole-architecture overview;
   - the AI chat panel;
   - the workload context, labelled as declared by the submitter.

   The title is the review's name, with source, license and hand-check note
   under it. A sticky dock holds the name, the Engineer/Stakeholder switch,
   Top, Ask questions and the theme toggle.
4. **One architecture graph per review; the open finding is a view of it.**
   The graph is the existing one, drawn from the code with no AI and capped
   at 60 resource boxes. It's laid out once and shared by both drawings,
   the overview and the card.
   - **Only claim what the data places.** The card highlights the boxes the
     finding is attached to, styled differently from nearby context boxes.
     It never draws an inferred route. Example: the bank demo's attack-chain
     finding is attached to the EC2 box only, so only that box lights up.
   - **Unplaced findings say "not placed on the map".** A "whole account"
     badge appears only with positive scope evidence.
   - **Counts come from the report's finding list, not the graph.** Box
     badges count linked findings in the chosen scope. The map states how
     many findings it places (bank demo: 15 links, 11 placed findings, 12 in
     the report).
   The open finding's card ends with "Location of this finding": the
   review's existing architecture graph with that finding's resources
   highlighted.
   - It's full width on desktop.
   - On phones it sits behind "Show on map", and the fix comes before the
     evidence.
   - The overview never follows the open finding. Each box shows a count
     ("5 findings · filter list", or "no findings shown").
5. **Stakeholder card order.**
   - What could happen, led by the everyday comparison where one exists
     (ADR-0062 rules).
   - What we're asking you to approve.
   - Still exposed.
   - Commitment tier, not price.
6. **Honest wording everywhere:**
   - "Step N of 7", not a made-up percentage;
   - "no findings shown", not "checked, fine";
   - "Check the citations against AWS guidance", not "check every claim";
   - the chat example labelled as an example;
   - no "mostly free" or "closes it" promises.

## Alternatives considered

- **Keep the current layout and only restyle it.** Rejected: summary-first
  ordering hides the findings, and that's the main problem.
- **Codex's flatter headline** ("Review your AWS Terraform before you
  deploy"). Rejected by Fernando: accurate, but it loses the product's point
  of view.
- **A stored map per finding.** Rejected: see the implementation analysis in the redesign record (outside the repo).
  It's the same data, plus storage and drift.
- **A dark "blueprint" site** (round 2, demo 3). Not chosen: the white grid
  reads calmer, and dark stays a theme.

## Consequences

- Every live feature on the keep-list must come back in the new layout:
  - search, sort and the finer filters;
  - Analysis quality and the summary numbers;
  - real quotes, and the separate risk and action assessments;
  - Share and Download;
  - dark mode across the site;
  - all the reviewer notes.
- The mockup's six-box diagram is a simplification. The real graph has 12
  nodes in 5 lanes for this demo (subnets, route table, key pair), so the
  highlight and the counts must work on the real layout.
- The work is split into small PRs, each updating `docs/feature-map.md`, in
  this order (Codex's cross-check, accepted 2026-12-08):
  1. Baseline screenshots, keep-list regression tests, and scoped tokens.
  2. Selection and placement contract: priority target, filters, counts and
     placement, on all three demo graphs plus edge cases.
  3. Review skeleton built from existing components.
  4. Both technical maps on a shared layout.
  5. Stakeholder layout with the current catalog.
  6. Home, Submit and Loading.
  7. Release gates: downloads, print, shares, chat and themes.
  8. A later ADR for AI-picked comparisons, if ever.

## Amendment (2026-12-09)

The decision above is kept as written. What shipped differs from it as
follows. Step 8 of PR #88 was a polish pass from Fernando's review, and PR
#89 followed his first review of the live site.

- **Top bar.** One thin, full-width sticky bar with only New review,
  Download, the theme toggle and Back to top (on reviews). It replaces the
  sticky dock in decision 3: the review name, the reader switch and Ask
  questions are not in the bar.
- **Reader switch.** It lives in the page, labelled "Read as", and heads the
  findings list. It is not in the bar.
- **Homepage example.** A single example card with an Engineer/Stakeholder
  switch, using the content width, instead of side-by-side readers.
- **Removed from the review page:** the "What we found" banner, the "Open
  recommended first action" button and the Simple/Detailed toggle. Engineer
  cards always show full detail. The priority finding opens on load
  instead.
- **Focused maps.** Each finding's map is contained in its card: a focused
  view of the shared graph (VPC zone, folded security groups) with "Show
  all N resources" to draw the full layout. The overview still never
  follows the open finding.
- **Attack-path arrows deferred.** The map does not draw routes between
  resources. Arrows wait until the graph has typed edges, which needs its
  own ADR and backend work.
- **PR plan.** The eight steps shipped together in one PR (#88); step 8 was
  polish, not AI-picked comparisons, which stay an open decision.
  `docs/feature-map.md` is not on `master` yet (PR #84), so its redesign
  entries are deferred to that PR.

## Amendment (2026-12-11): hotel comparisons

This closes the "Comparison world" open decision. The Stakeholder Brief's
everyday comparisons, pictures and section label ("In hotel terms") now
use a hotel instead of a farm. ADR-0062's rules are unchanged: same
facts, same "we haven't confirmed" cautions, and the twelve concerns with
no fair comparison still have none.

**The reader test was not run.** The rule above asked for a five-person
reader test before the hotel could replace the farm. Fernando waived it
and chose the hotel on a scored analysis instead: 4.3 for the hotel
against 3.1 for the farm, out of 5, weighted by the 28 catalog entries
that carry a comparison. His reasoning: if the hotel is better in most
situations, proceed. The analysis found that:

- far more readers have stayed in a hotel than worked on a farm;
- key cards that open only the rooms a job needs are least privilege
  almost word for word, and access findings are the largest group;
- the farm catalog had already borrowed a front desk, a shop, an office, a
  master key and a county limit, so one world now holds every entry;
- a hotel holds customer data, takes payments and has staff with
  different access, so serious findings don't read as quaint.

The hotel scored lower than the farm in one category (standby and
placement: 3 against 4) and tied in two (backups, encryption at rest).
This is a judgement on analysis, not reader evidence. If readers later
misread a comparison, fix that line in the hotel world rather than
switching back. `COMPARISON_LABEL` in `frontend/lib/stakeholder-brief.ts`
holds the label, and a unit test fails if farm words return to any
comparison, picture or protection job. Two names changed with it: the
"Gate rules" protection job is now "Door rules", and the internal picture
key `standby-barn` is now `standby-site`.

### Cloud-to-hotel mapping

Use one hotel element per cloud idea for every new comparison.

| Cloud idea | Hotel element |
|---|---|
| AWS account | The hotel |
| Account-wide limit or default | The hotel-wide limit |
| Firewall rule (security group) | The rule on a door: who may knock |
| Admin login port (SSH, RDP) | The staff door |
| Other sensitive port | A service door |
| Network route (reachable or not) | A path to the door |
| Public IP address | A door onto the street |
| Private network only | Reached only from the hotel's inside hallways |
| Function URL with no login | A side door that skips the front desk |
| Main API or app entrance | The front desk |
| Website front (CloudFront) | The main entrance |
| Web application firewall | A security check at the main entrance |
| Traffic inspection | A guard checking carts moving through the hallways |
| Storage bucket | A storeroom |
| Bucket public-access blocks | The storeroom's second lock |
| Bucket policy allowing anyone | A sign on the storeroom door saying anyone may come in |
| Database | The guest register (records); the guest-records office (as a place) |
| IAM role or identity | A staff member or contractor |
| IAM policy | Their key card |
| Wildcard / admin policy | A master key that opens every room |
| Least privilege | A key card for only the rooms the job needs |
| Role trust with no condition | An outside firm collecting key cards with no job reference or badge |
| Compute role with a broad policy | The delivery driver's card opening every back-of-house door |
| Permissions boundary | A separate rule that may still limit where they go |
| Availability Zone | A building (or the lobby, for placement) |
| Multi-AZ standby | A standby desk in a second building |
| Several instances in one zone | Several clerks all in one lobby |
| Backups / versions / point-in-time | Dated copies of the register or files |
| Backup retention period | How many nights of copies are kept |
| Deletion protection | A second sign-off before shredding the register |
| Queue / dead-letter queue | The order book / the failed-orders tray |
| Function concurrency | How many room-service orders the kitchen cooks at once |
| API throttling | The pace the front desk serves requests |
| CloudTrail | The long-term logbook of what staff did |
| Log file validation | Logbook pages numbered and sealed |
| Access logs | The sign-in log at the front desk; visitor log at the main entrance |
| Encryption at rest | Files sealed; copies carried out can't be read, people at the desk still can |
| Encryption in transit (TLS) | A sealed envelope instead of an open folder |
| Old TLS versions | An old kind of seal known to be easy to open |
| Notification topic | The message slots where notes wait for guests |

Rules for writers:

- Guests are the public. Staff are your own people and services. Outside
  firms are third parties.
- Keep "we haven't confirmed" in the comparison whenever the risk text has
  it. The comparison must never be stronger than the evidence.
- Never say anyone "got in" or "was robbed". The comparison describes a
  setting, not an incident.
- Avoid famous hotel incidents, brand names and anything about guests'
  safety in their rooms.

## Open decisions

- **Comparison world.** Closed 2026-12-11: hotel, without the reader test
  (see "Amendment (2026-12-11)"). Originally: the first release shipped
  with the live farm catalog (ADR-0062), and the hotel was to replace the
  farm only if it won a five-person reader test clearly. A picture-style
  map is still a separate, optional follow-up with its own accuracy check.
- **Everyday comparisons for AI-written findings** (today they get none,
  under ADR-0062 decision 3).
