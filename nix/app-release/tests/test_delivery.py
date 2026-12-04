import hashlib
import io
import json
import os
import tarfile
import tempfile
import unittest
from pathlib import Path
from typing import TYPE_CHECKING
from unittest import mock

from app_release.delivery import (
    CHUNK_BYTES,
    INCOMPLETE_DELIVERY,
    blobs_dir,
    delivered_name,
    receive,
)
from app_release.environment import Environment
from app_release.errors import CriticalError, ExitCode, FailedError, RejectedError
from app_release.output import Output
from app_release.podman import Image, PodmanError
from app_release.prune import PRUNE_AGE_SECONDS, prune
from app_release.reconcile import check, prepare, reconcile, waits_for_first_release
from app_release.release import release, rollback
from app_release.runner import Completed
from app_release.ssh import ssh_main
from app_release.state import State
from tests.base import MIGRATION, HostTestCase
from tests.fakes import PRE_STOP, SHA_A, SHA_B, app_json, claims, make_image, unit_json
from tests.test_ssh import SshTestCase, pipe_with
from tests.test_tools import Recorder

if TYPE_CHECKING:
    from app_release.config import Slot

OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json"


def blob_tar(blobs: dict[str, bytes]) -> bytes:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w") as archive:
        for name, content in blobs.items():
            info = tarfile.TarInfo(name)
            info.size = len(content)
            archive.addfile(info, io.BytesIO(content))
    return buffer.getvalue()


def named(*contents: bytes) -> dict[str, bytes]:
    return {hashlib.sha256(content).hexdigest(): content for content in contents}


class ReceiveTest(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.delivery = self.root / "delivery"

    def receive(self, data: bytes, prefix_bytes: int = 0, limit: int = 1024**3) -> int:
        """Receive `data` into a new delivery directory, `self.delivery`."""
        self.delivery = Path(tempfile.mkdtemp(dir=self.root))
        fd = pipe_with(data[prefix_bytes:])
        self.addCleanup(os.close, fd)
        return receive(fd, data[:prefix_bytes], self.delivery, limit=limit)

    def test_stores_blobs_that_match_their_digest(self) -> None:
        blobs = named(b"manifest", b"config")
        # The token reader may already have read the start of the stream.
        self.assertEqual(self.receive(blob_tar(blobs), prefix_bytes=700), 2)
        for name, content in blobs.items():
            self.assertEqual((blobs_dir(self.delivery) / name).read_bytes(), content)

    def test_an_empty_stream_holds_no_blobs(self) -> None:
        self.assertEqual(self.receive(b""), 0)
        self.assertEqual(list(self.delivery.iterdir()), [])

    def test_rejects_a_blob_that_does_not_match_its_name(self) -> None:
        name = hashlib.sha256(b"original").hexdigest()
        with self.assertRaisesRegex(RejectedError, "does not match its digest"):
            self.receive(blob_tar({name: b"tampered"}))
        self.assertEqual(list(blobs_dir(self.delivery).iterdir()), [])

    def test_rejects_members_that_are_not_blobs(self) -> None:
        for name in ("../etc/passwd", "blobs/sha256/" + "a" * 64, "A" * 64, "index.json"):
            with (
                self.subTest(name=name),
                self.assertRaisesRegex(RejectedError, "expected only regular files"),
            ):
                self.receive(blob_tar({name: b"x"}))
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode="w") as archive:
            link = tarfile.TarInfo("b" * 64)
            link.type = tarfile.SYMTYPE
            link.linkname = "/etc/shadow"
            archive.addfile(link)
        with self.assertRaisesRegex(RejectedError, "expected only regular files"):
            self.receive(buffer.getvalue())

    def test_rejects_a_blob_twice_an_oversized_stream_and_garbage(self) -> None:
        name, content = next(iter(named(b"layer").items()))
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode="w") as archive:
            for _ in range(2):
                info = tarfile.TarInfo(name)
                info.size = len(content)
                archive.addfile(info, io.BytesIO(content))
        with self.assertRaisesRegex(RejectedError, "twice"):
            self.receive(buffer.getvalue())
        with self.assertRaisesRegex(RejectedError, "larger than"):
            self.receive(blob_tar(named(b"x" * 2048)), limit=1024)
        with self.assertRaisesRegex(RejectedError, "not a valid tar archive"):
            self.receive(b"not a tar archive" * 100)

    def test_the_limits_count_tar_headers_and_blobs(self) -> None:
        name, content = next(iter(named(b"layer").items()))
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode="w", format=tarfile.PAX_FORMAT) as archive:
            info = tarfile.TarInfo(name)
            info.size = len(content)
            info.pax_headers = {"comment": "x" * 4096}
            archive.addfile(info, io.BytesIO(content))
        with self.assertRaisesRegex(RejectedError, "larger than its limit"):
            self.receive(buffer.getvalue(), limit=3072)
        fd = pipe_with(blob_tar(named(b"one", b"two", b"three")))
        self.addCleanup(os.close, fd)
        self.delivery = self.root / "counted"
        self.delivery.mkdir()
        with self.assertRaisesRegex(RejectedError, "more than 2 blobs"):
            receive(fd, b"", self.delivery, blob_limit=2)
        self.assertEqual(len(list(blobs_dir(self.delivery).iterdir())), 2)

    def test_the_limit_covers_sparse_members_and_bytes_after_the_archive(self) -> None:
        name, content = next(iter(named(b"x" * 2048).items()))
        # The first buffered read takes CHUNK_BYTES; only reading to the end finds the rest.
        with tempfile.TemporaryFile() as file:
            data = blob_tar({name: content})
            file.write(data + b"\0" * (CHUNK_BYTES + 1 - len(data)))
            file.seek(0)
            self.delivery.mkdir()
            with self.assertRaisesRegex(RejectedError, "larger than its limit"):
                receive(file.fileno(), b"", self.delivery, limit=CHUNK_BYTES)
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode="w", format=tarfile.GNU_FORMAT) as archive:
            info = tarfile.TarInfo(name)
            info.size = len(content)
            info.type = tarfile.GNUTYPE_SPARSE
            archive.addfile(info, io.BytesIO(content))
        with self.assertRaisesRegex(RejectedError, "expected only regular files"):
            self.receive(buffer.getvalue())

    def test_a_stalled_stream_is_rejected(self) -> None:
        data = blob_tar(named(b"layer"))
        read_end, write_end = os.pipe()
        self.addCleanup(os.close, read_end)
        self.addCleanup(os.close, write_end)
        os.write(write_end, data[:600])
        self.delivery.mkdir()
        with self.assertRaisesRegex(RejectedError, "stalled"):
            receive(read_end, b"", self.delivery, idle_timeout=0.1)


class DeliveredTestCase(HostTestCase):
    """The host test unit with `imageDelivery = "ssh"`, live at version 1."""

    def unit_data(self) -> dict[str, object]:
        data = super().unit_data()
        data["imageDelivery"] = "ssh"
        return data

    def deliver(
        self, images: dict[str, Image], *, layers: tuple[str, ...] = (), manifest: object = None
    ) -> Path:
        """Write the blobs of `images` as the forced command stores them."""
        delivery = self.path / "delivery"
        blobs = blobs_dir(delivery)
        blobs.mkdir(parents=True, exist_ok=True)
        for name, image in images.items():
            body = manifest or {
                "schemaVersion": 2,
                "mediaType": OCI_MANIFEST,
                "config": {"digest": f"sha256:{image.id}"},
                "layers": [{"digest": layer} for layer in layers],
            }
            (blobs / image.digest.removeprefix("sha256:")).write_text(json.dumps(body))
            (blobs / image.id).write_text("{}")
            app = self.world.unit.apps[name]
            self.world.loadable[delivered_name(app, image.digest)] = image
        return delivery

    def release_delivered(self, images: dict[str, Image], run_id: int = 100) -> None:
        self.outcome = release(
            self.world.context(),
            claims(run_id),
            {name: image.digest for name, image in images.items()},
            self.deliver(images),
        )

    def pulls(self) -> list[tuple[str, ...]]:
        return [call for call in self.world.calls if call[0] == "pull"]

    def start_without_state(self) -> None:
        """A host that never released the unit: no state, no images, nothing running."""
        self.world.store.path.unlink()
        self.world.states.clear()
        self.world.running.clear()
        self.world.names.clear()
        self.world.local.clear()


class DeliveredReleaseTest(DeliveredTestCase):
    def test_release_loads_the_delivered_images_and_never_pulls(self) -> None:
        v2 = self.publish(2, SHA_B)
        self.release_delivered(v2)
        self.assertEqual(self.outcome.result, "released")
        self.assertEqual(self.pulls(), [])
        state = self.state()
        for name, image in v2.items():
            self.assertEqual(state.apps[name].current.digest, image.digest)
            app = self.world.unit.apps[name]
            self.assertIn(("load", delivered_name(app, image.digest)), self.world.calls)
        index = json.loads((self.path / "delivery" / "index.json").read_text())
        self.assertEqual(len(index["manifests"]), 3)
        self.assertEqual(self.world.running["podman-jobs.service"], v2["jobs"].id)

    def test_an_image_on_the_host_is_not_loaded_again(self) -> None:
        v2 = self.publish(2, SHA_B)
        self.world.store_locally(self.repository("web"), v2["web"])
        self.release_delivered(v2)
        loads = [call[1] for call in self.world.calls if call[0] == "load"]
        self.assertEqual(len(loads), 2)
        self.assertFalse(any("/web:" in load for load in loads))

    def test_a_release_without_images_is_rejected(self) -> None:
        v2 = self.publish(2, SHA_B)
        before = self.state()
        with self.assertRaisesRegex(RejectedError, "brought no images"):
            release(self.world.context(), claims(100), {n: i.digest for n, i in v2.items()})
        self.assertEqual(self.state(), before)

    def test_a_layer_the_host_lacks_fails_as_an_incomplete_delivery(self) -> None:
        v2 = self.publish(2, SHA_B)
        delivery = self.deliver(v2, layers=("sha256:" + "f" * 64,))
        self.world.load_error = "reading blob sha256:fff: no such file or directory"
        before = self.state()
        with self.assertRaises(FailedError) as raised:
            release(
                self.world.context(), claims(100), {n: i.digest for n, i in v2.items()}, delivery
            )
        self.assertTrue(raised.exception.message.startswith(f"{INCOMPLETE_DELIVERY}: "))
        self.assertEqual(self.state(), before)

    def test_a_load_failure_with_every_layer_is_not_incomplete(self) -> None:
        v2 = self.publish(2, SHA_B)
        delivery = self.deliver(v2)
        self.world.load_error = "storage is full"
        with self.assertRaisesRegex(FailedError, "cannot load the delivered image") as raised:
            release(
                self.world.context(), claims(100), {n: i.digest for n, i in v2.items()}, delivery
            )
        self.assertNotIn(INCOMPLETE_DELIVERY, raised.exception.message)

    def test_a_loaded_image_that_differs_is_removed_and_rejected(self) -> None:
        v2 = self.publish(2, SHA_B)
        delivery = self.deliver(v2)
        name = delivered_name(self.world.unit.apps["jobs"], v2["jobs"].digest)
        self.world.loadable[name] = make_image("jobs-other", SHA_B)
        with self.assertRaisesRegex(RejectedError, "is not sha256:"):
            release(
                self.world.context(), claims(100), {n: i.digest for n, i in v2.items()}, delivery
            )
        self.assertNotIn(name, self.world.names)

    def test_only_single_platform_manifests_are_accepted(self) -> None:
        v2 = self.publish(2, SHA_B)
        index = {"schemaVersion": 2, "manifests": [{"digest": "sha256:" + "1" * 64}]}
        delivery = self.deliver(v2, manifest=index)
        with self.assertRaisesRegex(RejectedError, "not a single-platform image manifest"):
            release(
                self.world.context(), claims(100), {n: i.digest for n, i in v2.items()}, delivery
            )

    def test_the_first_release_starts_apps_without_state(self) -> None:
        self.start_without_state()
        v2 = self.publish(2, SHA_B)
        self.release_delivered(v2)
        self.assertEqual(self.outcome.result, "released")
        state = self.state()
        self.assertEqual(state.apps["web"].slot, "green")
        self.assertEqual(state.apps["worker"].slot, "green")
        self.assertIsNone(state.apps["jobs"].slot)
        for name, image in v2.items():
            self.assertEqual(state.apps[name].current.digest, image.digest)
            self.assertIsNone(state.apps[name].previous)
            self.assertEqual(state.apps[name].definition_hash, "def-1")
        self.assertEqual(self.upstream.read_text(), "127.0.0.1:8002\n")
        self.assertEqual(self.world.running["podman-jobs.service"], v2["jobs"].id)
        self.assertEqual(self.command_calls(PRE_STOP), [])
        self.assertIn(("restart", MIGRATION), self.world.calls)
        self.assertEqual(self.pulls(), [])

    def test_a_failed_first_release_stops_what_it_started(self) -> None:
        self.start_without_state()
        v2 = self.publish(2, SHA_B)
        self.world.unhealthy.add(v2["jobs"].id)
        with self.assertRaisesRegex(FailedError, "jobs: not healthy"):
            self.release_delivered(v2)
        self.assertFalse(self.world.store.path.exists())
        self.assertNotIn("podman-jobs.service", self.world.running)
        self.assertNotIn("podman-web-green.service", self.world.running)

    def test_a_first_release_whose_commit_fails_leaves_no_app_live(self) -> None:
        self.start_without_state()
        v2 = self.publish(2, SHA_B)
        real_save = self.world.store.save
        failed = False

        def save_then_fail(state: State) -> None:
            nonlocal failed
            real_save(state)
            if not failed:
                failed = True
                message = "simulated failure after the rename"
                raise OSError(message)

        with (
            mock.patch.object(self.world.store, "save", side_effect=save_then_fail),
            self.assertRaises(FailedError),
        ):
            self.release_delivered(v2)
        self.assertEqual(self.state().apps, {})
        self.assertNotIn("podman-jobs.service", self.world.running)
        self.assertNotIn("podman-web-green.service", self.world.running)
        # No boot-time dependency may start the failed release's image later.
        self.assertTrue(waits_for_first_release(self.world.context(), "jobs", None))
        self.assertTrue(waits_for_first_release(self.world.context(), "web", "green"))

    def test_a_failed_first_release_keeps_tags_it_did_not_set(self) -> None:
        self.start_without_state()
        stale = make_image("stale-web", SHA_A)
        self.world.local[stale.id] = stale
        self.world.names["localhost/app-release/web:blue"] = stale.id
        v2 = self.publish(2, SHA_B)
        self.world.unhealthy.add(v2["jobs"].id)
        with self.assertRaisesRegex(FailedError, "jobs: not healthy"):
            self.release_delivered(v2)
        self.assertEqual(self.world.names["localhost/app-release/web:blue"], stale.id)
        self.assertNotIn("localhost/app-release/web:green", self.world.names)
        self.assertNotIn("localhost/app-release/jobs:current", self.world.names)

    def test_a_tag_that_cannot_be_removed_makes_the_failure_critical(self) -> None:
        self.start_without_state()
        v2 = self.publish(2, SHA_B)
        self.world.unhealthy.add(v2["jobs"].id)
        error = PodmanError("storage is locked")
        with (
            mock.patch.object(self.world, "untag", side_effect=error),
            self.assertRaisesRegex(CriticalError, "jobs: cannot remove localhost/app-release/jobs"),
        ):
            self.release_delivered(v2)

    def test_a_release_of_the_current_digests_starts_apps_that_are_down(self) -> None:
        for unit in ("podman-web-blue.service", "podman-jobs.service"):
            self.world.states[unit] = "failed"
            self.world.running.pop(unit)
        self.outcome = release(
            self.world.context(),
            claims(100, sha=SHA_A),
            {name: image.digest for name, image in self.v1.items()},
            self.deliver(self.v1),
        )
        self.assertEqual(self.outcome.result, "released")
        self.assertIn("web: same image, but it is not running", self.world.output())
        self.assertEqual(self.world.running["podman-jobs.service"], self.v1["jobs"].id)
        self.assertEqual(self.world.running["podman-web-green.service"], self.v1["web"].id)
        self.assertNotIn("worker: same image", self.world.output())
        # The stopped recreate app has nothing to drain.
        self.assertEqual(self.command_calls(PRE_STOP), [])

    def test_a_manifest_larger_than_its_limit_is_rejected(self) -> None:
        v2 = self.publish(2, SHA_B)
        delivery = self.deliver(v2)
        manifest = blobs_dir(delivery) / v2["web"].digest.removeprefix("sha256:")
        manifest.write_bytes(b" " * (4 * 1024**2 + 1))
        with self.assertRaisesRegex(RejectedError, "larger than 4 MiB"):
            release(
                self.world.context(), claims(100), {n: i.digest for n, i in v2.items()}, delivery
            )

    def test_a_restart_whose_old_image_is_gone_has_nothing_to_restore(self) -> None:
        self.world.names = {
            name: image_id
            for name, image_id in self.world.names.items()
            if image_id != self.v1["jobs"].id
        }
        self.world.states["podman-jobs.service"] = "failed"
        self.world.running.pop("podman-jobs.service")
        v2 = self.publish(2, SHA_B)
        self.release_delivered(v2)
        self.assertEqual(self.outcome.result, "released")
        self.assertIn("jobs: its current image", self.world.output())
        self.assertEqual(self.command_calls(PRE_STOP), [])

    def test_rollback_uses_the_kept_previous_image(self) -> None:
        v2 = self.publish(2, SHA_B)
        self.release_delivered(v2)
        outcome = rollback(self.world.context(), claims(101, event_name="workflow_dispatch"))
        self.assertEqual(outcome.result, "rolled-back")
        state = self.state()
        for name, image in self.v1.items():
            self.assertEqual(state.apps[name].current.digest, image.digest)
        self.assertEqual(self.pulls(), [])

    def test_rollback_fails_clearly_when_the_previous_image_is_gone(self) -> None:
        v2 = self.publish(2, SHA_B)
        self.release_delivered(v2)
        before = self.state()
        old_web = self.v1["web"].id
        self.world.names = {n: i for n, i in self.world.names.items() if i != old_web}
        with self.assertRaisesRegex(FailedError, "no longer on the host"):
            rollback(self.world.context(), claims(101, event_name="workflow_dispatch"))
        self.assertEqual(self.state(), before)
        self.assertEqual(self.pulls(), [])


class DeliveredReconcileTest(DeliveredTestCase):
    def test_without_state_every_app_waits_for_its_first_release(self) -> None:
        self.start_without_state()
        reconcile(self.world.context())
        self.assertEqual(self.pulls(), [])
        self.assertEqual(self.world.restarts(), [])
        self.assertFalse(self.world.store.path.exists())
        self.assertEqual(self.world.output().count("waits for its first release"), 3)

    def test_an_app_whose_image_is_gone_stays_down_and_the_others_run(self) -> None:
        self.world.names = {n: i for n, i in self.world.names.items() if i != self.v1["jobs"].id}
        self.world.states["podman-jobs.service"] = "inactive"
        self.world.running.pop("podman-jobs.service")
        self.world.states["podman-web-blue.service"] = "inactive"
        self.world.running.pop("podman-web-blue.service")
        before = self.state()
        reconcile(self.world.context())
        self.assertEqual(self.world.restarts(), ["podman-web-blue.service"])
        self.assertIn("jobs: its current image", self.world.output())
        self.assertEqual(self.state().apps["jobs"], before.apps["jobs"])
        self.assertEqual(self.pulls(), [])

    def test_containers_wait_for_the_first_release_and_then_start(self) -> None:
        self.assertFalse(waits_for_first_release(self.world.context(), "web", "blue"))
        self.start_without_state()
        self.assertTrue(waits_for_first_release(self.world.context(), "web", "blue"))
        self.assertTrue(waits_for_first_release(self.world.context(), "jobs", None))
        v2 = self.publish(2, SHA_B)
        self.release_delivered(v2)
        containers: tuple[tuple[str, Slot | None], ...] = (
            ("web", "blue"),
            ("web", "green"),
            ("jobs", None),
        )
        for app, slot in containers:
            self.assertFalse(waits_for_first_release(self.world.context(), app, slot))

    def test_prepare_and_check_before_the_first_release(self) -> None:
        self.start_without_state()
        with self.assertRaisesRegex(FailedError, "waits for its first release"):
            prepare(self.world.context(), "web", "blue")
        check(self.world.context())
        self.assertIn("web: waits for its first release", self.world.output())


class DeliveredSshTest(SshTestCase):
    def setUp(self) -> None:
        super().setUp()
        path = self.environment.config_dir / "shop.json"
        data = json.loads(path.read_text())
        data["imageDelivery"] = "ssh"
        path.write_text(json.dumps(data))

    def release_with(self, data: bytes) -> tuple[int, str, list[Path]]:
        command = "release web@sha256:" + "1" * 64
        fd = pipe_with(self.token().encode() + b"\n" + data)
        self.addCleanup(os.close, fd)
        out = io.StringIO()
        seen: list[Path] = []

        def launch(*_args: object, **kwargs: object) -> int:
            delivered = kwargs["delivered"]
            assert isinstance(delivered, Path)
            seen.extend(sorted(blobs_dir(delivered).iterdir()))
            return ExitCode.OK

        with mock.patch("app_release.ssh._launch", side_effect=launch):
            code = ssh_main(self.environment, "shop", {"SSH_ORIGINAL_COMMAND": command}, fd, out)
        return code, out.getvalue(), seen

    def test_an_authorized_release_stores_its_images_until_it_ends(self) -> None:
        blobs = named(b"manifest", b"config")
        code, output, seen = self.release_with(blob_tar(blobs))
        self.assertEqual(code, ExitCode.OK, output)
        self.assertEqual(sorted(path.name for path in seen), sorted(blobs))
        self.assertIn("received 2 image blobs", output)
        self.assertEqual(list(self.environment.deliveries_dir().iterdir()), [])

    def test_a_tampered_blob_is_rejected_before_the_release_starts(self) -> None:
        code, output, seen = self.release_with(blob_tar({"a" * 64: b"tampered"}))
        self.assertEqual(code, ExitCode.REJECTED)
        self.assertIn("does not match its digest", output)
        self.assertEqual(seen, [])
        self.assertEqual(self.result(output)["result"], "failed")
        self.assertEqual(list(self.environment.deliveries_dir().iterdir()), [])

    def test_status_reports_the_delivery(self) -> None:
        code, output = self.call("status", self.token())
        self.assertEqual(code, ExitCode.OK, output)
        result = self.result(output)
        self.assertEqual(result["imageDelivery"], "ssh")
        self.assertEqual(result["repositories"], {"web": "ghcr.io/owner/web"})
        self.assertFalse(self.environment.deliveries_dir().exists())


class PruneTest(unittest.TestCase):
    def test_removes_old_unused_images_that_app_release_does_not_own(self) -> None:
        now = 2_000_000_000
        old = now - PRUNE_AGE_SECONDS - 1
        listing: list[dict[str, object]] = [
            {"Id": "vendor", "Names": ["docker.io/caddy:2", "docker.io/caddy:latest"]},
            {"Id": "dangling", "Names": None},
            {"Id": "young", "Names": ["docker.io/new:1"], "Created": now - 60},
            {"Id": "used", "Names": ["docker.io/db:1"], "Containers": 1},
            {"Id": "previous", "Names": None, "RepoDigests": ["ghcr.io/owner/web@sha256:1"]},
            {"Id": "delivered", "Names": ["ghcr.io/owner/web:sha256-2"]},
            {"Id": "slot", "Names": ["localhost/app-release/web:green"]},
        ]
        for entry in listing:
            entry.setdefault("Created", old)
        runner = Recorder({("podman", "images"): Completed(0, json.dumps(listing), "")})
        with tempfile.TemporaryDirectory() as name:
            root = Path(name)
            (root / "etc").mkdir()
            (root / "etc" / "shop.json").write_text(
                json.dumps(unit_json({"web": app_json("web", ports=(8001, 8002))}))
            )
            environment = Environment(
                podman="podman",
                systemctl="systemctl",
                systemd_run="systemd-run",
                bash="bash",
                executable="app-release",
                ca_file=None,
                config_dir=root / "etc",
                state_dir=root / "lib",
                run_dir=root / "run",
                cache_dir=root / "cache",
                runner=runner,
            )
            prune(environment, Output(io.StringIO()), now)
        removed = [call[2] for call in runner.calls if call[1] == "rmi"]
        self.assertEqual(removed, ["docker.io/caddy:2", "docker.io/caddy:latest", "dangling"])
        self.assertTrue(all("--force" not in call for call in runner.calls))


if __name__ == "__main__":
    unittest.main()
