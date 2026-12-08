# ArchiBrief redesign before screenshots

36 full-page JPEGs from release `2e2379d`, captured before adding the scoped tokens. Desktop is 1440 × 900 and phone is 390 × 844. The submit form lives on the landing page, so the second row shows it filled and ready to submit. The progress image shows the first stage of the local fixture flow.

| Screen | Desktop light | Desktop dark | Phone light | Phone dark |
| --- | --- | --- | --- | --- |
| Landing with empty submit form | [desktop light](landing-desktop-light.jpg) | [desktop dark](landing-desktop-dark.jpg) | [phone light](landing-phone-light.jpg) | [phone dark](landing-phone-dark.jpg) |
| Submit form filled with example inputs | [desktop light](submit-desktop-light.jpg) | [desktop dark](submit-desktop-dark.jpg) | [phone light](submit-phone-light.jpg) | [phone dark](submit-phone-dark.jpg) |
| Fixture progress, step 1 | [desktop light](fixture-progress-desktop-light.jpg) | [desktop dark](fixture-progress-desktop-dark.jpg) | [phone light](fixture-progress-phone-light.jpg) | [phone dark](fixture-progress-phone-dark.jpg) |
| 2019 bank breach pattern, Evidence Dashboard | [desktop light](breach-pattern-evidence-desktop-light.jpg) | [desktop dark](breach-pattern-evidence-desktop-dark.jpg) | [phone light](breach-pattern-evidence-phone-light.jpg) | [phone dark](breach-pattern-evidence-phone-dark.jpg) |
| 2019 bank breach pattern, Stakeholder Brief | [desktop light](breach-pattern-stakeholder-desktop-light.jpg) | [desktop dark](breach-pattern-stakeholder-desktop-dark.jpg) | [phone light](breach-pattern-stakeholder-phone-light.jpg) | [phone dark](breach-pattern-stakeholder-phone-dark.jpg) |
| Medicare data APIs, Evidence Dashboard | [desktop light](medicare-platform-evidence-desktop-light.jpg) | [desktop dark](medicare-platform-evidence-desktop-dark.jpg) | [phone light](medicare-platform-evidence-phone-light.jpg) | [phone dark](medicare-platform-evidence-phone-dark.jpg) |
| Medicare data APIs, Stakeholder Brief | [desktop light](medicare-platform-stakeholder-desktop-light.jpg) | [desktop dark](medicare-platform-stakeholder-desktop-dark.jpg) | [phone light](medicare-platform-stakeholder-phone-light.jpg) | [phone dark](medicare-platform-stakeholder-phone-dark.jpg) |
| Federal Election Commission databases, Evidence Dashboard | [desktop light](fec-database-evidence-desktop-light.jpg) | [desktop dark](fec-database-evidence-desktop-dark.jpg) | [phone light](fec-database-evidence-phone-light.jpg) | [phone dark](fec-database-evidence-phone-dark.jpg) |
| Federal Election Commission databases, Stakeholder Brief | [desktop light](fec-database-stakeholder-desktop-light.jpg) | [desktop dark](fec-database-stakeholder-desktop-dark.jpg) | [phone light](fec-database-stakeholder-phone-light.jpg) | [phone dark](fec-database-stakeholder-phone-dark.jpg) |

## Reproduce or verify

From `frontend` with the repo's installed dependencies and Chromium, run:

```powershell
$env:ARCHIBRIEF_REDESIGN_BASELINE = 'verify'
npm.cmd run test:e2e -- redesign-baseline.spec.ts --workers=2
Remove-Item Env:ARCHIBRIEF_REDESIGN_BASELINE
```

Use `capture` to write the matrix on the revision you want to record. Use `verify` to check byte-for-byte equality without changing the files. Byte comparison expects Windows and the same Playwright Chromium build (Playwright 1.64.1), since fonts and JPEG rendering can differ across systems. The screenshots use local exports, mocked Turnstile and the bundled demos. The capture holds the fixture timer at step 1 and fixes the rotating fact.
