# ADR 0067: Results First on the Review Page

**Status:** Accepted, 2026-12-10. Shipped in PR #108 (e3e6d06, reader
switch) and PR #109 (7ea789e, verdict, title card and downloads). Extends
ADR-0064 decision 3 and replaces the Download menu from PR #72 (moved to the
title card in PR #104, ADR-0066).

## Context

Even after ADR-0064 and ADR-0065, a reader opening a review first saw a tall
title card (source, license, hand-check disclaimer, Download menu) and had to
scroll or read the findings list to learn how bad things were. Fernando's
feedback: show the verdict immediately, and reduce scrolling before the
results. He chose option A from the results-first mockups on 2026-12-10.

## Decision

1. **Reader switch on its own above the Findings card** (PR #108), labelled
   "Read this review as" with a hint line, with equal 16px gaps above and
   below. It is no longer inside the findings heading (supersedes the "Read
   as" placement in the ADR-0064 amendment).
2. **A verdict box right after the title card** (PR #109): a one-line
   headline, the counts and a severity bar.
   - With critical or high findings it is outlined red and names them (for
     example "2 critical and 5 high-risk problems found.").
   - Otherwise it is green and says "Nothing serious found."
   - It never says "safe": the review only reports what it found
     (ADR-0064 decision 6).
3. **Compact title card.** The review name and source stay; the hand-check
   disclaimer moves into an "About this demo" fold.
4. **Separate HTML report, PDF and JSON buttons** replace the Download menu.
   PDF uses the browser's print view, which already prints every finding
   expanded.
5. **Phones open on the findings list**, not on the priority finding; tapping
   a card reads it (changes ADR-0065 decision 5's starting point).

## Alternatives considered

- **Keep the ADR-0064/0065 order** (title card, then the findings).
  Rejected: the verdict was only visible after reading the list.
- **Keep one Download menu.** Rejected: one more tap for every format, and
  the menu didn't offer a PDF.
- **"No issues" or "Safe" wording for clean results.** Rejected: absence of
  findings is not proof of safety.

## Consequences

- The verdict counts come from the same filter counts as the findings list,
  so the two can't disagree.
- Tests were updated for the separate download buttons and the phone
  list-first start.
- The hand-check disclaimer is one tap away instead of always visible.
