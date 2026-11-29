"""The release and rollback operations."""

from dataclasses import dataclass, replace
from pathlib import Path

from app_release import delivery
from app_release.config import AppConfig, Slot, other_slot
from app_release.context import Claims, Context
from app_release.errors import AppReleaseError, CriticalError, FailedError, RejectedError
from app_release.podman import Image, PodmanError
from app_release.state import AppState, HistoryEntry, Release, State
from app_release.steps import (
    StepError,
    Transaction,
    collect_garbage,
    draining_message,
    ensure_image,
    idle_busy,
    local_image,
    retire,
    start_dependencies,
)
from app_release.systemd import STOPPED_STATES


@dataclass(frozen=True)
class Target:
    """What one app becomes after the operation."""

    app: AppConfig
    image: Image
    current: Release
    previous: Release | None
    restart: bool
    """Start the app again: its image or its configured definition changed."""
    old_image_id: str | None
    """The image the app runs now, for recreate apps that may have to be restored."""
    first: bool = False
    """The app's first release on this host, so a failure leaves it without image tags."""
    stopped: bool = False
    """Nothing runs that could be drained or restored: a first release or a stopped app."""


@dataclass(frozen=True)
class Outcome:
    result: str
    message: str
    state: State


def require_state(ctx: Context) -> State:
    state = ctx.store.load()
    if state is None:
        message = (
            f"unit {ctx.unit.name} has no release state yet; "
            f"start app-release-{ctx.unit.name}.service on the host first"
        )
        raise FailedError(message)
    missing = sorted(set(ctx.unit.apps) - set(state.apps))
    if missing:
        message = (
            f"{', '.join(missing)} not bootstrapped yet; "
            f"start app-release-{ctx.unit.name}.service on the host first"
        )
        raise FailedError(message)
    return state


def _release_state(ctx: Context) -> State:
    """The state a release starts from.

    A unit whose releases deliver their images cannot bootstrap from `:production`, so its
    first release starts the apps that have no state yet.
    """
    if not ctx.unit.delivered:
        return require_state(ctx)
    state = ctx.store.load()
    return state if state is not None else State(highest_run_id=0, apps={})


def _running_image(ctx: Context, app: AppConfig, app_state: AppState) -> Image | None:
    image = ctx.images.inspect(app.active_tag(app_state.slot))
    if image is None:
        image = local_image(ctx, app, app_state.current.digest)
    return image


def _target(
    ctx: Context,
    app: AppConfig,
    app_state: AppState,
    image: Image,
    current: Release,
) -> Target:
    """Classify one app: unchanged, content-identical or changed (DESIGN release step 4)."""
    definition_changed = app.definition_hash != app_state.definition_hash
    running = None if app.blue_green else _running_image(ctx, app, app_state)
    if image.digest == app_state.current.digest:
        down = ctx.services.active_state(app.unit(app_state.slot)) in STOPPED_STATES
        if definition_changed:
            ctx.out.line(f"{app.name}: same image, changed host definition; restarting it")
        elif down:
            # For example after its image was gone and the release brought it again.
            ctx.out.line(f"{app.name}: same image, but it is not running; starting it")
        return Target(
            app=app,
            image=image,
            current=current,
            previous=app_state.previous,
            restart=definition_changed or down,
            old_image_id=running.id if running is not None and not down else None,
            stopped=down,
        )
    if running is None and app.blue_green:
        running = _running_image(ctx, app, app_state)
    if running is not None and running.content == image.content:
        if definition_changed:
            ctx.out.line(
                f"{app.name}: content-identical image, changed host definition; restarting it"
            )
        else:
            ctx.out.line(f"{app.name}: content-identical to the running image; no restart")
        return Target(
            app=app,
            image=image,
            current=current,
            previous=app_state.previous,
            restart=definition_changed,
            old_image_id=running.id,
        )
    return Target(
        app=app,
        image=image,
        current=current,
        previous=app_state.current,
        restart=True,
        old_image_id=running.id if running is not None else None,
    )


def _check_draining(ctx: Context, state: State, targets: list[Target]) -> None:
    for target in targets:
        app = target.app
        slot = state.apps[app.name].slot
        if target.restart and app.blue_green and slot is not None:
            busy = idle_busy(ctx, app, slot)
            if busy is not None:
                raise FailedError(draining_message(app, busy))


def _ensure_old_images(ctx: Context, state: State, targets: list[Target]) -> list[Target]:
    """Recreate apps that restart need their running image to fall back to."""
    resolved = []
    for target in targets:
        app = target.app
        if not target.restart or app.blue_green or target.stopped or target.old_image_id:
            resolved.append(target)
            continue
        digest = state.apps[app.name].current.digest
        if not ctx.unit.delivered:
            resolved.append(replace(target, old_image_id=ensure_image(ctx, app, digest).id))
            continue
        old = local_image(ctx, app, digest)
        if old is None:
            # Podman keeps an image while a container uses it, so nothing runs it either.
            ctx.out.warn(f"{app.name}: its current image {digest} is gone; nothing to restore")
        resolved.append(replace(target, old_image_id=old.id if old is not None else None))
    return resolved


def _migrate(ctx: Context, targets: dict[str, Target]) -> None:
    migration = ctx.unit.migration
    if migration is None:
        return
    target = targets[migration.app]
    tag = target.app.local_tag("candidate")
    ctx.out.line(f"running migration {migration.service} with {target.image.digest}")
    ctx.images.tag(target.image.id, tag)
    try:
        # Restart rather than start: a migration unit that an earlier host configuration kept
        # active stays active after the switch, and starting it again would do nothing.
        error = ctx.services.restart(migration.service, timeout=None)
    finally:
        try:
            ctx.images.untag(target.image.id, tag)
        except PodmanError as untag_error:
            ctx.out.warn(untag_error.message)
    if error is not None:
        message = f"migration {migration.service} failed: {error}; nothing changed"
        raise FailedError(message)
    ctx.out.line(f"migration {migration.service} finished")


def _retag(ctx: Context, state: State, targets: list[Target]) -> None:
    """Point the active tag of apps that did not restart at their new current image."""
    for target in targets:
        if target.restart:
            continue
        tag = target.app.active_tag(state.apps[target.app.name].slot)
        try:
            ctx.images.tag(target.image.id, tag)
        except PodmanError as error:
            ctx.out.warn(f"{target.app.name}: {error.message}; the next reconcile fixes the tag")


def _next_state(
    state: State,
    targets: list[Target],
    *,
    highest_run_id: int,
    entry: HistoryEntry,
) -> State:
    apps = dict(state.apps)
    for target in targets:
        old = state.apps[target.app.name]
        slot: Slot | None = old.slot
        definition_hash = old.definition_hash
        if target.restart:
            definition_hash = target.app.definition_hash
            if target.app.blue_green and old.slot is not None:
                slot = other_slot(old.slot)
        apps[target.app.name] = AppState(
            slot=slot,
            definition_hash=definition_hash,
            current=target.current,
            previous=target.previous,
        )
    return State(highest_run_id=highest_run_id, apps=apps, history=state.history).with_history(
        entry
    )


def _history(
    ctx: Context, operation: str, result: str, claims: Claims, targets: list[Target]
) -> HistoryEntry:
    return HistoryEntry(
        at=ctx.clock.now(),
        operation=operation,
        result=result,
        run_id=claims.run_id,
        actor=claims.actor,
        apps={target.app.name: target.current.digest for target in targets},
    )


def _apply(  # noqa: PLR0913 - the operation's inputs, passed by keyword
    ctx: Context,
    state: State,
    targets: list[Target],
    *,
    claims: Claims,
    operation: str,
    result: str,
    highest_run_id: int,
    migrate: bool,
    stored: State | None = None,
) -> State:
    """DESIGN release steps 5 to 10 for the classified targets.

    `stored` is the state to restore on failure when it differs from `state`, which a first
    release extends with the apps it starts.
    """
    _check_draining(ctx, state, targets)
    targets = _ensure_old_images(ctx, state, targets)
    restarting = [target for target in targets if target.restart]
    if migrate and restarting:
        _migrate(ctx, {target.app.name: target for target in targets})
    entry = _history(ctx, operation, result, claims, targets)
    blue_green: list[tuple[AppConfig, Slot, Image]] = []
    for target in restarting:
        slot = state.apps[target.app.name].slot
        if target.app.blue_green and slot is not None:
            blue_green.append((target.app, other_slot(slot), target.image))
    recreate = sorted(
        (target for target in restarting if not target.app.blue_green),
        key=lambda target: (target.app.priority, target.app.name),
    )
    transaction = Transaction(ctx)
    try:
        if blue_green:
            transaction.start_idle_slots(blue_green)
        for target in recreate:
            transaction.restart_recreate(target.app, target.image, target.old_image_id)
        transaction.switch([(app, slot) for app, slot, _ in blue_green])
        new_state = _next_state(state, targets, highest_run_id=highest_run_id, entry=entry)
        transaction.commit(new_state, stored or state)
    except StepError as error:
        raise transaction.fail(error.message) from None
    except AppReleaseError as error:
        raise transaction.fail(error.message) from None
    except Exception as error:
        # After something moved, any error must restore the previous version.
        message = f"unexpected error: {error!r}"
        raise transaction.fail(message) from error
    _finish(ctx, state, targets, [(app, other_slot(slot)) for app, slot, _ in blue_green])
    return new_state


def _finish(
    ctx: Context, state: State, targets: list[Target], retirements: list[tuple[AppConfig, Slot]]
) -> None:
    """Steps after the commit. The operation has succeeded, so failures are only warnings."""
    try:
        _retag(ctx, state, targets)
        retire(ctx, retirements)
        collect_garbage(ctx)
    except Exception as error:  # noqa: BLE001 - the release is committed; report and carry on
        ctx.out.warn(f"after the switch: unexpected error: {error!r}")


def _summary(targets: list[Target]) -> str:
    return ", ".join(f"{target.app.name}@{target.current.digest}" for target in targets)


def _first_release(
    ctx: Context, state: State, app: AppConfig, image: Image, record: Release
) -> tuple[State, Target]:
    """Start an app of a delivered unit that has no state yet in its idle slot."""
    ctx.out.line(f"{app.name}: first release on this host")
    app_state = AppState(
        slot="blue" if app.blue_green else None,
        definition_hash=None,
        current=record,
        previous=None,
    )
    target = Target(
        app=app,
        image=image,
        current=record,
        previous=None,
        restart=True,
        old_image_id=None,
        first=True,
        stopped=True,
    )
    return state.with_app(app.name, app_state), target


def release(
    ctx: Context, claims: Claims, digests: dict[str, str], delivered: Path | None = None
) -> Outcome:
    state = _release_state(ctx)
    if claims.run_id < state.highest_run_id:
        message = (
            f"run {claims.run_id} is older than run {state.highest_run_id}, "
            "which already released a newer commit; nothing changed"
        )
        ctx.out.line(message)
        return Outcome("superseded", message, state)
    stored = state
    start_dependencies(ctx)
    if ctx.unit.delivered:
        delivery.load(ctx, delivered, digests)
    images = {
        name: ensure_image(ctx, ctx.unit.apps[name], digest) for name, digest in digests.items()
    }
    for name, image in images.items():
        if image.revision != claims.sha:
            message = (
                f"{name}: image {image.digest} has revision {image.revision or 'none'}, "
                f"but the release is for commit {claims.sha}"
            )
            raise RejectedError(message)
    now = ctx.clock.now()
    targets = []
    for name in sorted(digests):
        app = ctx.unit.apps[name]
        image = images[name]
        new_record = Release(image.digest, image.revision, claims.run_id, now)
        app_state = state.apps.get(name)
        if app_state is None:
            state, target = _first_release(ctx, state, app, image, new_record)
            targets.append(target)
            continue
        same = image.digest == app_state.current.digest
        record = app_state.current if same else new_record
        targets.append(_target(ctx, app, app_state, image, current=record))
    highest = max(state.highest_run_id, claims.run_id)
    if not any(target.restart for target in targets):
        entry = _history(ctx, "release", "unchanged", claims, targets)
        new_state = _next_state(state, targets, highest_run_id=highest, entry=entry)
        ctx.store.save(new_state)
        _finish(ctx, state, targets, [])
        return Outcome("unchanged", f"nothing to restart; recorded {_summary(targets)}", new_state)
    try:
        new_state = _apply(
            ctx,
            state,
            targets,
            claims=claims,
            operation="release",
            result="released",
            highest_run_id=highest,
            migrate=True,
            stored=stored,
        )
    except AppReleaseError as error:
        problems = _untag_first(ctx, targets)
        if problems:
            message = f"{error.message}; {'; '.join(problems)}"
            raise CriticalError(message) from None
        raise
    return Outcome("released", f"released {_summary(targets)}", new_state)


def _untag_first(ctx: Context, targets: list[Target]) -> list[str]:
    """Remove the tags of a failed first release's images, so no container starts them later.

    Returns the tags that remain.
    """
    problems = []
    for target in targets:
        if not target.first:
            continue
        for container in target.app.units:
            tag = target.app.local_tag(container)
            tagged = ctx.images.inspect(tag)
            if tagged is None or tagged.id != target.image.id:
                continue
            try:
                ctx.images.untag(target.image.id, tag)
            except PodmanError as untag_error:
                problems.append(f"{target.app.name}: cannot remove {tag}: {untag_error.message}")
    return problems


def _rollback_image(ctx: Context, app: AppConfig, digest: str) -> Image:
    if not ctx.unit.delivered:
        return ensure_image(ctx, app, digest)
    image = local_image(ctx, app, digest)
    if image is None:
        message = (
            f"{app.name}: the previous image {digest} is no longer on the host, so unit "
            f"{ctx.unit.name} cannot roll back; revert the change on the default branch and "
            "release the new commit instead"
        )
        raise FailedError(message)
    return image


def rollback(ctx: Context, claims: Claims) -> Outcome:
    state = require_state(ctx)
    missing = sorted(name for name in ctx.unit.apps if state.apps[name].previous is None)
    if missing:
        message = f"nothing to roll back: {', '.join(missing)} has no previous version"
        raise FailedError(message)
    start_dependencies(ctx)
    targets = []
    for name in sorted(ctx.unit.apps):
        app = ctx.unit.apps[name]
        app_state = state.apps[name]
        previous = app_state.previous
        if previous is None:
            continue
        image = _rollback_image(ctx, app, previous.digest)
        target = _target(ctx, app, app_state, image, current=previous)
        # A rollback always swaps current and previous, also when nothing restarts.
        targets.append(replace(target, previous=app_state.current))
    if not any(target.restart for target in targets):
        entry = _history(ctx, "rollback", "rolled-back", claims, targets)
        new_state = _next_state(state, targets, highest_run_id=state.highest_run_id, entry=entry)
        ctx.store.save(new_state)
        _finish(ctx, state, targets, [])
        return Outcome("rolled-back", f"rolled back to {_summary(targets)}", new_state)
    new_state = _apply(
        ctx,
        state,
        targets,
        claims=claims,
        operation="rollback",
        result="rolled-back",
        highest_run_id=state.highest_run_id,
        migrate=False,
    )
    return Outcome("rolled-back", f"rolled back to {_summary(targets)}", new_state)
