---
name: review-fix
description: Use when asked to review a pull request and fix its findings in the same review loop.
---

# Review and fix

Review a pull request, fix what blocks it, and review the whole pull request again, with at most three reviews. Then report and stop, because every further review finds something.

Work in a dedicated worktree on a draft pull request, and add commits rather than amending or force-pushing. Note the time you start.

## Review

Each review is one new read-only GPT-6.3 Astra agent at medium effort. Give it the range from base to head and the pull request's description, and ask it to review the change. For each finding it gives the file and line, what goes wrong, and how it knows. It also quotes comments and documentation that aren't worth what they cost their readers.

When the change handles sign-in, permissions, secrets, or untrusted input, add a security reviewer on Claude Opus 5.6 to the first review, because Astra can refuse that job.

If your harness can't run a model, use T3 Code's `delegate_task`. If nothing can run it, ask the user for another, and never substitute one yourself.

## Fix

A finding blocks when realistic use would lose or corrupt data, leak something private, open a security hole, crash, break a feature, a deployment, or a release, or give a wrong result that someone would act on. Confirm each finding in the code before you act on it, and drop what you can't confirm.

- Fix every finding that blocks, with a test that fails without the fix. Never move one to an issue, also when it was there before the change or the description accepts it.
- Fix any other finding when that is less work than writing its issue.
- File an issue for the rest that someone would run into, one for all findings with the same cause. Drop what remains.
- Make the cuts to comments and documentation.
- Put a choice between durable product or architecture directions to the user.

If you fixed a finding that blocks, review the whole pull request again, not only the fixes. Tell the reviewer which findings you filed or dropped, so that it doesn't repeat them. After the third review, confirm the fixes with tests alone.

Run the full gate after the last change.

## Report

Post one comment on the pull request:

- One table row per finding: the review that found it (1, 2, or 3, and whether it was the security reviewer), whether it blocks, its file and line, what goes wrong, and the commit that fixed it, its issue, or why it was dropped.
- One line with the number of reviews, the gate's result, and the total time.
- Any risk that remains.
- Last, the line `Reviewed through <full SHA of the head>.`, which `standards land` looks for. It counts the line only in a comment by the repository's owner or the account running `land`.

Run `gh pr ready` unless a question to the user is open. If you may land the pull request and are confident in it, land it. Otherwise report CI as pending, and stop.
