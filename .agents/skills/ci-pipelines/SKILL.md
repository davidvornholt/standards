---
name: ci-pipelines
description: Use when adding or changing continuous integration, GitHub Actions workflows, runners, caches, or deployment pipelines.
---

# CI pipelines

CI fails closed. A step that can't establish what it relies on, such as a diff, a signature, or a gate result, takes the full path or fails the run.

Keep CI fast, because agents and the user wait for it on every pull request. When you add or change a workflow, measure a real run and remove what makes it slow without dropping a check.

Reference external actions by their major-version tag, such as `actions/checkout@v7`, not by commit SHA. The owner accepts the risk that a tag is retargeted, so don't propose SHA pins.

Each job bills at least one minute, so fold sub-minute checks into an existing job that runs at the same trust level.

## GitHub behavior

A workflow-level `paths` filter can't prove that a gate has nothing to check, because GitHub evaluates it against a bounded list of changed files. Classify the checked-out diff in a job instead.

GitHub counts a skipped job as a passing required check, so a run that skips a gate must not report the required check's name.

For a few seconds after a run reports `completed`, its job list can still show a job as missing or unfinished. A step that reads a job's conclusion then retries for about half a minute before it fails.

## Caches

Save Actions caches only from successful default-branch runs. Others only restore them.

Leave package and browser stores at their tools' default paths, because Turbo's strict environment hides the variables that relocate them.

Never cache image layers with `type=gha`, because their churn in the shared Actions cache quota costs more than the cache saves. Cache them in the image's registry instead, as `type=registry,ref=ghcr.io/<owner>/<image>:buildcache`. Every build reads it, and only default-branch push builds write it, with `mode=max,image-manifest=true,oci-mediatypes=true,compression=zstd`. The export delays the release, and zstd takes a third of gzip's time. Registry retention must keep the `:buildcache` tag.

## Deployment

Release to production only a commit whose exact tree passed the full quality gate. Only [pull request previews](../declarative-infra/references/pr-previews.md#decisions) deploy without waiting for it. Serialize deployments with FIFO queueing (`concurrency.queue: max`), because otherwise a late run for an older commit can evict the pending run for the newest one.

The gate loads an app's production build in a browser and fails on an uncaught page error, because a server-only module in the browser bundle can leave every page unresponsive while every other test passes. The browser suite of the ux-ui skill does this.

The job that builds an app's image also starts the container, waits for its health check, sends SIGTERM, and fails unless the app exits with 0 or 143, because a shell or runtime running as PID 1 can ignore the signal.
