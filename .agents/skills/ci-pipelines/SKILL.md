---
name: ci-pipelines
description: Use when changing continuous integration, GitHub Actions workflows, runners, caches, or deployment pipelines.
---

# CI pipelines

CI fails closed. A step that can't establish what it relies on, such as a diff, a signature, or a gate result, takes the full path or fails the run.

Reference external actions by their major-version tag, such as `actions/checkout@v7`, not by commit SHA. The owner accepts the risk that a tag is retargeted, so don't propose SHA pins.

Each job bills at least one minute, so fold sub-minute checks into an existing job that runs at the same trust level.

## GitHub behavior

A workflow-level `paths` filter can't prove that a gate has nothing to check, because GitHub evaluates it against a bounded list of changed files. Classify the checked-out diff in a job instead.

GitHub counts a skipped job as a passing required check. On runs that skip a gate, the job that reports its required check needs another name.

A run can report `completed` while its job list still shows a job as missing or unfinished for a few seconds. A step that reads a job's conclusion after its run completes reads the job list again with a short backoff, for about half a minute, before it fails, and fails at once on a job that concluded anything but `success`.

## Caches

Save caches only from successful default-branch runs. Other runs only restore them.

Leave package and browser stores at their tools' default paths. Turbo's strict environment hides the variables that relocate a store from the tools a task spawns.

Never cache image layers with `type=gha`, because their churn in the shared Actions cache quota costs more than the cache saves. Cache them in the image's registry instead, as `type=registry,ref=ghcr.io/<owner>/<image>:buildcache`. Every build reads it, and only default-branch push builds write it, with `mode=max,image-manifest=true,oci-mediatypes=true,compression=zstd`. The export runs after the image is pushed and delays the release, and when dependencies change, gzip spends about a minute compressing the dependency layers that zstd compresses in under 20 seconds. Registry retention must keep the `:buildcache` tag.

## Deployment

Release to production only a commit whose exact tree passed the full quality gate. A pull request preview is the exception: it deploys once its image passes the migration and health smoke test, without waiting for the gate, under the protections in [Pull request previews](../declarative-infra/references/pr-previews.md#workflows). Serialize deployments with FIFO queueing (`concurrency.queue: max`), because otherwise a late run for an older commit can evict the pending run for the newest one.

The gate loads an app's production build in a browser and fails on an uncaught page error, because a server-only module in the browser bundle can leave every page unresponsive while every test passes. In a browser suite, every `scanWcag22AaViolations` call checks this.

Before a release, the job that builds the app's image starts the container, waits for its health check, sends SIGTERM, and fails unless the app exits as the [app-release contract](../declarative-infra/references/app-release.md) requires, because a shell or runtime running as PID 1 can ignore the signal.
