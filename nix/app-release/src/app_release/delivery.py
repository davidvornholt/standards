"""Images a release brings along over SSH, for units with `imageDelivery = "ssh"`.

After the token line, the release's stdin holds a tar stream of registry blobs, each named
by the hex of its sha256 digest: the manifest and config of every image, and the layers the
host may lack. The forced command verifies each blob while it stores it, before the
operation starts. The operation then loads every requested image the host does not have yet
from those blobs, under the name `<imageRepository>:sha256-<hex>`, so the image is found by
`<imageRepository>@<digest>` like a pulled one.
"""

import contextlib
import hashlib
import io
import json
import os
import re
import select
import shutil
import tarfile
import time
from collections.abc import Buffer
from dataclasses import dataclass
from pathlib import Path
from typing import IO, cast

from app_release.config import AppConfig
from app_release.context import Context
from app_release.errors import FailedError, RejectedError
from app_release.podman import PodmanError

BLOB_NAME = re.compile(r"[0-9a-f]{64}")
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
DELIVERY_LIMIT_BYTES = 16 * 1024**3
"""Counts every byte of the stream, tar headers included."""
BLOB_LIMIT = 4096
MANIFEST_LIMIT_BYTES = 4 * 1024**2
IDLE_TIMEOUT_SECONDS = 120
CHUNK_BYTES = 1024 * 1024
SCHEMA_VERSION = 2
MANIFEST_TYPES = frozenset(
    {
        "application/vnd.oci.image.manifest.v1+json",
        "application/vnd.docker.distribution.manifest.v2+json",
    }
)
INCOMPLETE_DELIVERY = "incomplete delivery"
"""Starts the message of a release that failed because the host lacks a layer the release
left out; the action then sends every layer."""


def delivered_name(app: AppConfig, digest: str) -> str:
    return f"{app.image_repository}:{digest.replace(':', '-')}"


def blobs_dir(delivery: Path) -> Path:
    return delivery / "blobs" / "sha256"


class _Input(io.RawIOBase):
    """Stdin after the token line: the bytes read with the token, then the descriptor."""

    def __init__(self, fd: int, prefix: bytes, idle_timeout: float, limit: int) -> None:
        super().__init__()
        self.fd = fd
        self.prefix = prefix
        self.idle_timeout = idle_timeout
        self.remaining = limit

    def readable(self) -> bool:
        return True

    def readinto(self, buffer: Buffer, /) -> int:
        view = memoryview(buffer).cast("B")
        if self.prefix:
            data = self.prefix[: len(view)]
            self.prefix = self.prefix[len(data) :]
        else:
            ready, _, _ = select.select([self.fd], [], [], self.idle_timeout)
            if not ready:
                message = f"the image stream stalled for {self.idle_timeout:.0f} s"
                raise RejectedError(message)
            data = os.read(self.fd, len(view))
        self.remaining -= len(data)
        if self.remaining < 0:
            message = "the image stream is larger than its limit"
            raise RejectedError(message)
        view[: len(data)] = data
        return len(data)


def receive(  # noqa: PLR0913 - the stream and its limits, which tests lower
    fd: int,
    prefix: bytes,
    delivery: Path,
    *,
    limit: int = DELIVERY_LIMIT_BYTES,
    blob_limit: int = BLOB_LIMIT,
    idle_timeout: float = IDLE_TIMEOUT_SECONDS,
) -> int:
    """Store the blobs of the tar stream on `fd` in `delivery`; returns how many it held.

    Rejects anything but regular files named by a digest whose content matches it, and
    streams larger than `limit` bytes or with more than `blob_limit` blobs.
    """
    source = io.BufferedReader(_Input(fd, prefix, idle_timeout, limit), CHUNK_BYTES)
    if not source.peek(1):
        return 0
    blobs = blobs_dir(delivery)
    blobs.mkdir(mode=0o700, parents=True)
    count = 0
    total = 0
    try:
        with tarfile.open(fileobj=source, mode="r|") as archive:
            for member in archive:
                # A sparse member expands to more than the stream holds.
                if (
                    not member.isfile()
                    or member.issparse()
                    or BLOB_NAME.fullmatch(member.name) is None
                ):
                    message = (
                        f"the image stream holds {member.name[:80]!r}; expected only "
                        "regular files named by the hex of their sha256 digest"
                    )
                    raise RejectedError(message)
                if count >= blob_limit:
                    message = f"the image stream holds more than {blob_limit} blobs"
                    raise RejectedError(message)
                total += member.size
                if total > limit:
                    message = "the image stream is larger than its limit"
                    raise RejectedError(message)
                content = archive.extractfile(member)
                if content is None:
                    message = f"cannot read blob {member.name[:12]} from the image stream"
                    raise RejectedError(message)
                _store(content, blobs, member.name)
                count += 1
            # Read past the end of the archive, so the limit covers every byte sent.
            while source.read(CHUNK_BYTES):
                pass
    except tarfile.TarError as error:
        message = f"the image stream is not a valid tar archive: {error}"
        raise RejectedError(message) from None
    return count


def _store(content: IO[bytes], blobs: Path, name: str) -> None:
    target = blobs / name
    if target.exists():
        message = f"the image stream holds blob {name[:12]} twice"
        raise RejectedError(message)
    partial = blobs / f"{name}.partial"
    digest = hashlib.sha256()
    with partial.open("xb") as output:
        while chunk := content.read(CHUNK_BYTES):
            digest.update(chunk)
            output.write(chunk)
    if digest.hexdigest() != name:
        partial.unlink()
        message = f"blob {name[:12]} in the image stream does not match its digest"
        raise RejectedError(message)
    partial.rename(target)


def remove(delivery: Path | None) -> None:
    if delivery is not None:
        shutil.rmtree(delivery, ignore_errors=True)


def prune_stale(directory: Path, max_age: float, now: float | None = None) -> None:
    """Remove entries of `directory` older than `max_age` seconds, left by stopped runs."""
    if not directory.is_dir():
        return
    now = time.time() if now is None else now
    for entry in directory.iterdir():
        with contextlib.suppress(OSError):
            if now - entry.stat().st_mtime > max_age:
                shutil.rmtree(entry, ignore_errors=True)


@dataclass(frozen=True)
class _Manifest:
    app: AppConfig
    digest: str
    media_type: str
    size: int
    config: str
    layers: tuple[str, ...]


def _descriptor_digest(value: object, where: str) -> str:
    digest = value.get("digest") if isinstance(value, dict) else None
    if not isinstance(digest, str) or DIGEST.fullmatch(digest) is None:
        message = f"{where} has no sha256 digest"
        raise RejectedError(message)
    return digest


def _manifest(blobs: Path, app: AppConfig, digest: str) -> _Manifest:
    path = blobs / digest.removeprefix("sha256:")
    try:
        with path.open("rb") as file:
            raw = file.read(MANIFEST_LIMIT_BYTES + 1)
    except FileNotFoundError:
        message = (
            f"{app.name}: the host does not have {app.image_repository}@{digest}, and the "
            "release did not bring its manifest"
        )
        raise RejectedError(message) from None
    if len(raw) > MANIFEST_LIMIT_BYTES:
        message = f"{app.name}: the manifest {digest} is larger than 4 MiB"
        raise RejectedError(message)
    try:
        parsed: object = json.loads(raw)
    except (json.JSONDecodeError, UnicodeDecodeError):
        parsed = None
    if not isinstance(parsed, dict):
        message = f"{app.name}: the manifest {digest} is not a JSON object"
        raise RejectedError(message)
    data = cast("dict[str, object]", parsed)
    media_type = data.get("mediaType", "application/vnd.oci.image.manifest.v1+json")
    single = media_type in MANIFEST_TYPES and "manifests" not in data
    if data.get("schemaVersion") != SCHEMA_VERSION or not single:
        message = (
            f"{app.name}: {digest} is not a single-platform image manifest; deliver the "
            "digest of the manifest for the host's platform"
        )
        raise RejectedError(message)
    config = _descriptor_digest(data.get("config"), f"{app.name}: the manifest's config")
    if not (blobs / config.removeprefix("sha256:")).is_file():
        message = f"{app.name}: the release did not bring the image config {config}"
        raise RejectedError(message)
    layers = data.get("layers")
    if not isinstance(layers, list):
        message = f"{app.name}: the manifest {digest} has no layer list"
        raise RejectedError(message)
    return _Manifest(
        app=app,
        digest=digest,
        media_type=str(media_type),
        size=len(raw),
        config=config,
        layers=tuple(_descriptor_digest(layer, f"{app.name}: a layer") for layer in layers),
    )


def _write_layout(delivery: Path, manifests: dict[str, _Manifest]) -> None:
    (delivery / "oci-layout").write_text('{"imageLayoutVersion":"1.0.0"}\n')
    index = {
        "schemaVersion": 2,
        "mediaType": "application/vnd.oci.image.index.v1+json",
        "manifests": [
            {
                "mediaType": manifest.media_type,
                "digest": manifest.digest,
                "size": manifest.size,
                "annotations": {"org.opencontainers.image.ref.name": name},
            }
            for name, manifest in manifests.items()
        ],
    }
    (delivery / "index.json").write_text(json.dumps(index) + "\n")


def load(ctx: Context, delivery: Path | None, digests: dict[str, str]) -> None:
    """Load every requested image the host does not have yet from the delivered blobs."""
    pending: dict[str, tuple[AppConfig, str]] = {}
    for name in sorted(digests):
        app = ctx.unit.apps[name]
        if not ctx.images.exists(f"{app.image_repository}@{digests[name]}"):
            pending.setdefault(delivered_name(app, digests[name]), (app, digests[name]))
    if not pending:
        return
    if delivery is None:
        missing = ", ".join(f"{app.name}@{digest}" for app, digest in pending.values())
        message = f"the host does not have {missing}, and the release brought no images"
        raise RejectedError(message)
    blobs = blobs_dir(delivery)
    manifests = {name: _manifest(blobs, app, digest) for name, (app, digest) in pending.items()}
    _write_layout(delivery, manifests)
    for name, manifest in manifests.items():
        _load_one(ctx, delivery, name, manifest)


def _load_one(ctx: Context, delivery: Path, name: str, manifest: _Manifest) -> None:
    app = manifest.app
    ctx.out.line(f"{app.name}: loading the delivered image {manifest.digest}")
    try:
        ctx.images.load(delivery, name)
    except PodmanError as error:
        blobs = blobs_dir(delivery)
        if any(not (blobs / layer.removeprefix("sha256:")).exists() for layer in manifest.layers):
            message = (
                f"{INCOMPLETE_DELIVERY}: {app.name}: the host lacks a layer the release left "
                f"out: {error.message}"
            )
            raise FailedError(message) from None
        message = f"{app.name}: cannot load the delivered image {manifest.digest}: {error.message}"
        raise FailedError(message) from None
    image = ctx.images.inspect(f"{app.image_repository}@{manifest.digest}")
    config_id = manifest.config.removeprefix("sha256:")
    if image is None or image.digest != manifest.digest or image.id != config_id:
        ctx.images.remove(name)
        message = f"{app.name}: the loaded image is not {manifest.digest}; it was removed again"
        raise RejectedError(message)
