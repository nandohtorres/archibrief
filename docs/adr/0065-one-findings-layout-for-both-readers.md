# ADR 0065: One Findings Layout for Both Readers

**Status:** Accepted, 2026-12-10. Shipped in PR #101 (e32ddfa, Stakeholder)
and PR #102 (4d67d1e, Engineer). Extends ADR-0064 decision 3; the list of
findings no longer opens one at a time in place on wide screens.

## Context

After ADR-0064 the findings were an accordion: one finding open at a time,
inside a long page. On the bank demo (12 findings) a reader had to scroll a
long way to compare findings or get back to the list, and the Engineer and
Stakeholder readers used different layouts, so switching readers moved
everything on the page. Fernando's feedback on the live site: too much
scrolling, and the two readers should look like the same product. He chose
option 1, "same split, two voices", on 2026-12-10.

## Decision

1. **Wide screens (900px and up), both readers:** a fixed-height card (640px)
   with a scrolling list on the left (360px) and the open finding in its own
   scrolling pane on the right. An empty state shows when nothing is selected.
2. **Same frame, different voice.** Only the content of the detail pane
   differs between readers (Engineer evidence and fix, or the Stakeholder
   Brief rows from ADR-0062). List rows show severity and the action only.
3. **One-line count above the list** (for example "12 findings · 2 critical ·
   5 high · 4 medium"). Engineer filters are one row of counted pills; empty
   filters hide.
4. **Location map stays capped** (260px) inside the detail pane, with "Open
   the full architecture map", which scrolls to the Architecture section with
   that resource selected. The ADR-0064 rule that the overview never follows
   the open finding still holds.
5. **Phones, both readers:** one finding at a time with "← All findings". No
   nested scrolling on touch. Filtering, searching or sorting returns to the
   list.
6. **Print is unchanged:** every finding still prints expanded.

## Alternatives considered

- **Split for Stakeholder only** (PR #101 alone). Rejected the same day:
  switching readers changed the whole layout.
- **Keep the accordion for both.** Rejected: it is the scrolling Fernando
  asked to remove.
- **Split on phones too.** Rejected: two scrolling panes inside a scrolling
  page are hard to use on touch.

## Consequences

- One layout to test and keep accessible instead of two; Playwright covers
  both readers at 1440px and 390px.
- The detail pane scrolls on its own, so long Engineer findings no longer
  push the rest of the page down.
- Which finding opens first on phones was later changed by ADR-0067 (the list
  comes first).
