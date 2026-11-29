"""The host's image prune when releases deliver images: images app-release owns stay.

`podman image prune --all` removes every image no container uses, including the previous
release that a rollback of a delivered unit needs, because such a host cannot pull it again.
This prune removes the same images except those app-release owns: names in an app's image
repository or under `localhost/app-release`. The garbage collection of each release keeps
those to what the release states need.
"""

from app_release.config import LOCAL_IMAGE_PREFIX, configured_units
from app_release.environment import Environment
from app_release.output import Output
from app_release.podman import ImageSummary, Podman, repository_of

PRUNE_AGE_SECONDS = 7 * 24 * 3600
"""Like `podman image prune --filter until=168h`: an image built later may be about to run."""


def _owned(image: ImageSummary, repositories: set[str]) -> bool:
    return any(
        name.startswith(f"{LOCAL_IMAGE_PREFIX}/") or repository_of(name) in repositories
        for name in (*image.names, *image.repo_digests)
    )


def prune(environment: Environment, out: Output, now: float) -> None:
    """Remove old images that no container uses and app-release does not own."""
    repositories = {
        app.image_repository
        for unit in configured_units(environment.config_dir)
        for app in environment.load_unit(unit).apps.values()
    }
    podman = Podman(environment.podman, environment.runner, None)
    for image in podman.images():
        if image.containers > 0 or image.created is None:
            continue
        if now - image.created < PRUNE_AGE_SECONDS or _owned(image, repositories):
            continue
        # Removing by ID fails for an image with more than one name; podman deletes the
        # image with its last name.
        for name in image.names or (image.id,):
            error = podman.remove(name)
            if error is not None:
                # A container may have started to use it since the listing.
                out.warn(f"prune: cannot remove {name}: {error}")
                break
            out.line(f"prune: removed {name}")
