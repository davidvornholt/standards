---
name: review-fix
description: Use when asked to review a pull request and fix its findings in the same review loop.
---

# Review and fix

Have a GPT-6.3 Astra subagent at medium effort review the pull request, through T3 Code's `delegate_task` if your harness can't run it. If the change handles sign-in, permissions, secrets, or untrusted input, also have a Claude Opus 5.6 subagent review its security, which Astra sometimes refuses to do.

Fix every finding that blocks: with realistic use, it would lose data, leak something private, open a security hole, crash, break a feature or a release, or give a wrong result that someone would act on. Fix others only when that is less work than writing an issue. File issues for the rest that someone would run into, so that the pull request lands sooner. Cut comments and documentation that aren't worth reading.

If you fixed a finding that blocks, have the whole pull request reviewed again, not only the fixes, up to three reviews in total.

Then comment on the pull request with a table of all findings: which review and model found each, its kind and severity, what goes wrong, and what became of it. End with the line `Reviewed through <full SHA of the head>.`, which `standards land` looks for.
