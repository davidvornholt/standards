---
name: review-fix
description: Use when asked to review a pull request and fix its findings in the same review loop.
---

# Review and fix

Note the time when you start, and keep the pull request in draft while you work, because each push to a ready one starts a full CI run.

Have a GPT-6.3 Astra subagent at medium effort review the pull request. If the change is security-sensitive, also have a Claude Opus 5.6 subagent review its security once.

Fix every finding that would do someone real harm in realistic use. Fix others only when that is less work than writing an issue. File issues for the rest that someone would run into, so that the pull request lands sooner. Cut comments and documentation that aren't worth reading.

If you fixed a finding that would do real harm, have the whole pull request reviewed again, not only the fixes, up to three reviews in total.

Then comment on the pull request in this form, with one row per finding.

```md
<number> reviews in <total time> minutes. The last review covered <full SHA of the commit it reviewed>.

| Review | Found by | Kind | Severity | What goes wrong | Outcome |
| --- | --- | --- | --- | --- | --- |
| 1 | GPT-6.3 Astra | bug, security, test, docs, or other | serious or minor | … | fixed in <commit>, filed as #<issue>, or dropped because … |

Review-fix finished at <full SHA of the head>.
```
