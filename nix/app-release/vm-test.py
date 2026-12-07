# The NixOS test driver prepends REVISIONS (image name -> revision label).
import json
import shlex

RESULT_PREFIX = "APP_RELEASE_RESULT "
APPS = ("web", "worker", "jobs")
SSH = (
    "ssh -i /etc/app-release-test/ssh-key -o BatchMode=yes -o StrictHostKeyChecking=no"
    " -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR root@localhost"
)
STATE = "/var/lib/app-release/shop/state.json"
DEPOT_SSH = SSH.replace("/etc/app-release-test/ssh-key", "/etc/app-release-test/depot-ssh-key")
DEPOT_STATE = "/var/lib/app-release/depot/state.json"
API = "localhost:5000/owner/api"
BLOBS = "/root/blobs"
HELD = "/root/held"


def state() -> dict:
    return json.loads(machine.succeed(f"cat {STATE}"))


def active_state(unit: str) -> str:
    return machine.succeed(f"systemctl show -p ActiveState --value {unit}").strip()


def invocation(unit: str) -> str:
    return machine.succeed(f"systemctl show -p InvocationID --value {unit}").strip()


def served(port: int = 80) -> str:
    return machine.succeed(f"curl -fsS -m 5 http://localhost:{port}/").strip()


def lines(path: str) -> list[str]:
    return machine.succeed(f"cat {path} 2>/dev/null || true").split()


def digest(app: str, image: str) -> str:
    reference = f"docker://localhost:5000/owner/{app}:{image}"
    return machine.succeed(
        "skopeo inspect --tls-verify=false --format '{{.Digest}}' " + reference
    ).strip()


def token_options(claims: dict[str, str | int]) -> str:
    return " ".join(
        f"--{name.replace('_', '-')} {shlex.quote(str(value))}" for name, value in claims.items()
    )


def result_of(command: str, status: int, output: str, expect: int) -> dict:
    print(output)
    assert status == expect, f"{command!r} exited {status}, expected {expect}"
    results = [line for line in output.splitlines() if line.startswith(RESULT_PREFIX)]
    assert results, f"{command!r} printed no result line"
    return json.loads(results[-1][len(RESULT_PREFIX) :])


def call(command: str, expect: int, **claims: str | int) -> tuple[dict, str]:
    options = token_options(claims)
    status, output = machine.execute(f"mint-token {options} | {SSH} {shlex.quote(command)}")
    return result_of(command, status, output, expect), output


def api_refs(images: list[str]) -> str:
    return " ".join(f"{API}@{API_DIGESTS[image]}" for image in images)


def fetch(images: list[str], held: list[str] | None = None) -> None:
    """Read the images into BLOBS like the action, leaving out the layers of `held`."""
    machine.succeed(f"rm -rf {BLOBS} {HELD} && touch {HELD}")
    if held:
        machine.succeed(f"echo | image-blobs layers {api_refs(held)} >{HELD}")
    machine.succeed(f"echo | image-blobs fetch {BLOBS} {HELD} {api_refs(images)}")


def depot(
    command: str, expect: int, blobs: str | None = None, **claims: str | int
) -> tuple[dict, str]:
    """Call unit depot with the token, followed by the blobs in `blobs` as a tar stream."""
    options = token_options({"repository": "owner/depot", **claims})
    stream = f"; tar -C {blobs} -cf - $(ls {blobs})" if blobs else ""
    status, output = machine.execute(
        f"{{ mint-token {options}{stream}; }} | {DEPOT_SSH} {shlex.quote(command)}"
    )
    return result_of(command, status, output, expect), output


def depot_release(image: str, run_id: int, expect: int = 0) -> tuple[dict, str]:
    command = f"release api@{API_DIGESTS[image]}"
    return depot(command, expect, BLOBS, sha=REVISIONS[image], run_id=run_id)


def depot_state() -> dict:
    return json.loads(machine.succeed(f"cat {DEPOT_STATE}"))


def release(images: dict[str, str], run_id: int, sha: str, expect: int = 0) -> tuple[dict, str]:
    command = "release " + " ".join(f"{app}@{DIGESTS[images[app]][app]}" for app in APPS)
    return call(command, expect, sha=sha, run_id=run_id)


def same(image: str) -> dict[str, str]:
    return dict.fromkeys(APPS, image)


def start_load() -> None:
    machine.succeed("rm -rf /run/load && mkdir -p /run/load")
    machine.succeed(
        "systemd-run --unit=load --collect --service-type=exec $(command -v load-generator)"
    )
    machine.wait_until_succeeds("test -s /run/load/served")


def stop_load() -> list[str]:
    machine.succeed("touch /run/load/stop")
    machine.wait_until_fails("systemctl is-active --quiet load.service")
    failed = lines("/run/load/failed")
    assert not failed, f"{len(failed)} requests failed: {machine.succeed('cat /run/load/errors')}"
    responses = lines("/run/load/served")
    print(f"load: {len(responses)} requests, versions {sorted(set(responses))}")
    return responses


def caddy_connections(port: int) -> str:
    """The sockets Caddy holds to a slot port; keep-alive keeps them pooled between requests."""
    return f"ss -Htnp dst 127.0.0.1:{port} | grep -F '(\"caddy\"'"


def wait_stopped(unit: str) -> None:
    machine.wait_until_succeeds(
        f"systemctl show -p ActiveState --value {unit} | grep -Eqx 'inactive|failed'", timeout=90
    )


def apps_state(data: dict) -> dict:
    return {app: data["apps"][app] for app in APPS}


def current_digests(data: dict) -> dict[str, str]:
    return {app: data["apps"][app]["current"]["digest"] for app in APPS}


def previous_digests(data: dict) -> dict[str, str | None]:
    return {app: (data["apps"][app]["previous"] or {}).get("digest") for app in APPS}


def digests_of(image: str) -> dict[str, str]:
    return DIGESTS[image]


machine.start()

with subtest("bootstrap from :production"):
    machine.wait_for_unit("app-release-shop.service")
    machine.wait_for_unit("caddy.service")
    DIGESTS = {image: {app: digest(app, image) for app in APPS} for image in REVISIONS}
    assert served() == "v1"
    assert served(9000) == "v1"
    data = state()
    assert data["highestRunId"] == 0
    # jobs-early-client started the jobs container before the reconcile; its prepare step
    # tagged the image, and the reconcile restarted it once to record its definition.
    assert [entry["operation"] for entry in data["history"]] == ["bootstrap", "refresh"]
    assert active_state("jobs-early-client.service") == "active"
    assert machine.succeed("systemctl show -p NRestarts --value podman-jobs.service").strip() == "0"
    assert lines("/run/pre-stop.log") == ["pre-stop", "jobs", "jobs"]
    machine.succeed("rm /run/pre-stop.log")
    assert current_digests(data) == digests_of("v1")
    assert previous_digests(data) == dict.fromkeys(APPS)
    assert data["apps"]["web"]["current"]["revision"] == REVISIONS["v1"]
    assert data["apps"]["web"]["slot"] == "blue"
    assert data["apps"]["worker"]["slot"] == "blue"
    assert data["apps"]["jobs"]["slot"] is None
    assert active_state("podman-web-blue.service") == "active"
    assert active_state("podman-web-green.service") == "inactive"
    assert active_state("podman-worker-blue.service") == "active"
    assert machine.succeed("sysctl -n net.ipv4.tcp_migrate_req").strip() == "1"
    machine.succeed("mint-token --init")

with subtest("a unit that gets its images by delivery waits for its first release"):
    API_DIGESTS = {image: digest("api", image) for image in REVISIONS}
    machine.wait_for_unit("app-release-depot.service")
    machine.succeed(
        "journalctl -u app-release-depot.service | grep -F 'api: waits for its first release'"
    )
    machine.fail(f"test -e {DEPOT_STATE}")
    # api-early-client requires the container at boot; its condition skips it without failing.
    machine.wait_for_unit("api-early-client.service")
    assert active_state("podman-api-blue.service") == "inactive"
    machine.succeed(
        "journalctl -u podman-api-blue.service | grep -F 'api waits for its first release'"
    )
    machine.fail(f"podman image exists {API}@{API_DIGESTS['v1']}")
    output = machine.succeed("app-release check depot 2>&1")
    assert "api: waits for its first release" in output, output
    result, _ = depot("status", 0)
    assert result["imageDelivery"] == "ssh"
    assert result["repositories"] == {"api": API}
    assert result["apps"] == {}
    assert (
        machine.succeed(
            "systemctl show -p ActiveState --value app-release-image-prune.timer"
        ).strip()
        == "active"
    )

with subtest("requests that fail authorization or validation are rejected"):
    before = state()
    v2 = "release " + " ".join(f"{app}@{DIGESTS['v2'][app]}" for app in APPS)
    good: dict[str, str | int] = {"sha": REVISIONS["v2"], "run_id": 100}
    rejections: list[tuple[dict[str, str | int], str]] = [
        ({"repository": "owner/other"}, "repository"),
        ({"repository": "Owner/Shop"}, "repository"),
        ({"ref": "refs/heads/feature"}, "ref"),
        ({"audience": "sigstore"}, "not valid"),
        ({"expires_in": -600}, "expired"),
        ({"event": "pull_request"}, "pull_request"),
        ({"run_attempt": "0"}, "run_attempt"),
    ]
    for overrides, fragment in rejections:
        result, output = call(v2, 2, **{**good, **overrides})
        assert result["result"] == "failed"
        assert fragment in output, f"{overrides}: {fragment!r} missing"
    call("rm -rf /", 2, **good)
    call("release web@" + DIGESTS["v2"]["web"], 2, **good)
    call("rollback", 2, **good)
    result, output = call(v2, 2, sha=REVISIONS["v1"], run_id=100)
    assert "revision" in output
    result, _ = call("status", 0, jti="replayed")
    assert result["result"] == "status"
    assert result["apps"]["web"]["digest"] == DIGESTS["v1"]["web"]
    _, output = call("status", 2, jti="replayed")
    assert "already used" in output
    assert state() == before
    assert served() == "v1"

with subtest("release v2 blue to green with zero failed requests"):
    start_load()
    machine.wait_until_succeeds(caddy_connections(8001), timeout=10)
    # The release switches traffic, drains and stops the old slot while load runs.
    result, output = release(same("v2"), 100, REVISIONS["v2"])
    # Stopping the old slot closed Caddy's pooled connections to it.
    machine.wait_until_fails(caddy_connections(8001), timeout=10)
    responses = stop_load()
    worker_retiring = machine.succeed(
        "systemctl show -p ActiveState -p SubState podman-worker-blue.service"
    ).split()
    assert result["result"] == "released"
    assert set(responses) == {"v1", "v2"}, responses
    assert responses[-1] == "v2"
    assert result["apps"]["web"] == {
        "repository": "localhost:5000/owner/web",
        "digest": DIGESTS["v2"]["web"],
        "previousDigest": DIGESTS["v1"]["web"],
        "slot": "green",
    }
    data = state()
    assert data["highestRunId"] == 100
    assert current_digests(data) == digests_of("v2")
    assert previous_digests(data) == digests_of("v1")
    assert data["apps"]["web"]["slot"] == "green"
    assert data["apps"]["worker"]["slot"] == "green"
    assert served(9000) == "v2"
    assert lines("/var/lib/migrations.log") == ["v2"]
    assert lines("/run/pre-stop.log") == ["pre-stop", "jobs", "jobs"]
    assert active_state("podman-web-blue.service") == "inactive"
    assert active_state("podman-worker-green.service") == "active"
    # Revision 2: the old worker was only told to stop and is still draining. It drains in
    # the `stop` sub-state, while ExecStop runs; the reconcile does not wait for a worker there.
    assert sorted(worker_retiring) == ["ActiveState=deactivating", "SubState=stop"], worker_retiring

with subtest("a release while the old worker drains fails fast and changes nothing"):
    before = state()
    result, output = release(same("v3"), 101, REVISIONS["v3"], expect=1)
    assert result["result"] == "failed"
    assert (
        "worker: the previous worker in slot blue is still draining; nothing changed. "
        "Re-run this release after it stops." in output
    )
    assert state() == before
    assert lines("/var/lib/migrations.log") == ["v2"]
    assert served() == "v2"
    wait_stopped("podman-worker-blue.service")

with subtest("an older run is superseded"):
    before = state()
    result, _ = release(same("v3"), 99, REVISIONS["v3"])
    assert result["result"] == "superseded"
    assert state() == before

with subtest("a failed health check keeps the live version serving"):
    before = state()
    pre_stops = lines("/run/pre-stop.log")
    start_load()
    result, output = release(same("broken"), 102, REVISIONS["broken"], expect=1)
    responses = stop_load()
    assert result["result"] == "failed"
    assert "web: not healthy within 15 s" in output
    assert set(responses) == {"v2"}
    assert state() == before
    assert result["apps"]["web"]["digest"] == DIGESTS["v2"]["web"]
    assert lines("/run/pre-stop.log") == pre_stops
    wait_stopped("podman-web-blue.service")
    wait_stopped("podman-worker-blue.service")

with subtest("a failed migration moves nothing"):
    before = state()
    units = {unit: invocation(unit) for unit in ("podman-web-green.service", "podman-jobs.service")}
    machine.succeed("touch /run/fail-migration")
    result, output = release(same("v3"), 103, REVISIONS["v3"], expect=1)
    machine.succeed("rm /run/fail-migration")
    assert "migration shop-migrate.service failed" in output
    assert state() == before
    assert {unit: invocation(unit) for unit in units} == units
    assert active_state("podman-web-blue.service") == "inactive"

with subtest("a content-identical image is recorded without a restart"):
    units = {
        unit: invocation(unit)
        for unit in (
            "podman-web-green.service",
            "podman-worker-green.service",
            "podman-jobs.service",
        )
    }
    migrations = lines("/var/lib/migrations.log")
    pre_stops = lines("/run/pre-stop.log")
    result, _ = release(same("v2b"), 104, REVISIONS["v2b"])
    assert result["result"] == "unchanged"
    data = state()
    assert data["highestRunId"] == 104
    assert current_digests(data) == digests_of("v2b")
    assert previous_digests(data) == digests_of("v1")
    assert {unit: invocation(unit) for unit in units} == units
    assert lines("/var/lib/migrations.log") == migrations
    assert lines("/run/pre-stop.log") == pre_stops

with subtest("a recreate app that fails its health check is reverted"):
    before = state()
    pre_stops = lines("/run/pre-stop.log")
    start_load()
    images = {"web": "v3", "worker": "v3", "jobs": "v3broken"}
    result, output = release(images, 105, REVISIONS["v3"], expect=1)
    responses = stop_load()
    assert "jobs: not healthy within 15 s" in output
    assert set(responses) == {"v2"}
    assert state() == before
    assert served(9000) == "v2"
    # preStopCommand ran before the restart and again before the revert.
    assert len(lines("/run/pre-stop.log")) == len(pre_stops) + 6
    wait_stopped("podman-web-blue.service")
    wait_stopped("podman-worker-blue.service")

with subtest("release v3"):
    start_load()
    result, _ = release(same("v3"), 106, REVISIONS["v3"])
    responses = stop_load()
    assert result["result"] == "released"
    assert set(responses) == {"v2", "v3"}
    assert responses[-1] == "v3"
    data = state()
    assert current_digests(data) == digests_of("v3")
    assert previous_digests(data) == digests_of("v2b")
    assert data["apps"]["web"]["slot"] == "blue"
    assert served(9000) == "v3"
    wait_stopped("podman-worker-green.service")

with subtest("rollback toggles between the last two versions"):
    for run_id, version, slot, current, previous in (
        (107, "v2", "green", "v2b", "v3"),
        (108, "v3", "blue", "v3", "v2b"),
    ):
        start_load()
        result, _ = call("rollback", 0, event="workflow_dispatch", run_id=run_id)
        responses = stop_load()
        assert result["result"] == "rolled-back"
        assert responses[-1] == version
        data = state()
        assert data["highestRunId"] == 106
        assert data["apps"]["web"]["slot"] == slot
        assert current_digests(data) == digests_of(current)
        assert previous_digests(data) == digests_of(previous)
        assert served(9000) == version
        wait_stopped(f"podman-worker-{'green' if slot == 'blue' else 'blue'}.service")

with subtest("garbage collection keeps only current and previous images"):
    for image in ("v1", "v2", "broken", "v3broken"):
        machine.fail(f"podman image exists localhost:5000/owner/web@{DIGESTS[image]['web']}")
    for image in ("v2b", "v3"):
        machine.succeed(f"podman image exists localhost:5000/owner/web@{DIGESTS[image]['web']}")

with subtest("a reboot restores the released slot and version"):
    before = state()
    machine.shutdown()
    machine.start()
    machine.wait_for_unit("app-release-shop.service")
    assert served() == "v3"
    assert served(9000) == "v3"
    assert active_state("podman-web-blue.service") == "active"
    assert active_state("podman-web-green.service") == "inactive"
    assert active_state("podman-worker-blue.service") == "active"
    assert apps_state(state()) == apps_state(before)

with subtest("changed slot ports are applied without failed requests"):
    before = state()
    units = {
        unit: invocation(unit) for unit in ("podman-worker-blue.service", "podman-jobs.service")
    }
    start_load()
    machine.succeed("/run/current-system/specialisation/changed/bin/switch-to-configuration test")
    responses = stop_load()
    assert set(responses) == {"v3"}
    data = state()
    assert data["apps"]["web"]["slot"] == "green"
    assert data["apps"]["web"]["definitionHash"] != before["apps"]["web"]["definitionHash"]
    assert current_digests(data) == current_digests(before)
    assert data["history"][-1]["operation"] == "refresh"
    assert {unit: invocation(unit) for unit in units} == units
    assert served(8102) == "v3"
    assert machine.succeed("cat /var/lib/app-release/shop/web.upstream").strip() == "127.0.0.1:8102"
    machine.fail("curl -fsS -m 5 http://localhost:8001/")
    assert active_state("podman-web-blue.service") == "inactive"

with subtest("an unchanged app that stays down fails the check, not the host switch"):
    machine.succeed("app-release check shop")
    # The blue worker stops passing its health check, and its green slot cannot start.
    machine.succeed("podman exec worker-blue rm /www/index.html")
    # The recreate app stops passing its health check too; the reconcile leaves it alone.
    machine.succeed("podman exec jobs rm /www/health")
    jobs = invocation("podman-jobs.service")
    pre_stops = lines("/run/pre-stop.log")
    drop_in = "/run/systemd/system/podman-worker-green.service.d"
    machine.succeed(
        f"mkdir -p {drop_in}",
        f"printf '[Service]\\nExecStartPre=%s\\n' \"$(type -P false)\" >{drop_in}/fail.conf",
        "systemctl daemon-reload",
    )
    # Switching back changes the web definition, so the reconcile runs.
    machine.succeed("/run/booted-system/bin/switch-to-configuration test")
    machine.succeed("journalctl -u app-release-shop.service | grep -F 'worker stays down'")
    data = state()
    assert data["apps"]["web"]["slot"] == "blue"
    assert data["apps"]["worker"]["slot"] == "blue"
    assert active_state("podman-worker-green.service") == "inactive"
    assert invocation("podman-jobs.service") == jobs
    assert lines("/run/pre-stop.log") == pre_stops
    status, output = machine.execute("app-release check shop")
    print(output)
    assert status == 1, f"app-release check exited {status}, expected 1"
    assert "worker: not healthy" in output
    assert "jobs: not healthy" in output

with subtest("the first delivered release loads the image and starts the app"):
    fetch(["v1"])
    result, output = depot_release("v1", 200)
    assert result["result"] == "released"
    assert "api: first release on this host" in output
    assert "received" in output
    assert served(8202) == "v1"
    data = depot_state()
    assert data["apps"]["api"]["slot"] == "green"
    assert data["apps"]["api"]["current"]["digest"] == API_DIGESTS["v1"]
    machine.succeed(f"podman image exists {API}@{API_DIGESTS['v1']}")
    machine.succeed(f"podman image exists {API}:{API_DIGESTS['v1'].replace(':', '-')}")
    machine.succeed('test -z "$(ls -A /var/cache/app-release/deliveries)"')

with subtest("a delivery that does not match the requested digests is refused"):
    before = depot_state()
    fetch(["v2"])
    # A blob whose content does not match its name.
    manifest = f"{BLOBS}/{API_DIGESTS['v2'].removeprefix('sha256:')}"
    machine.succeed(f"echo >>{manifest}")
    _, output = depot_release("v2", 201, expect=2)
    assert "does not match its digest" in output
    # The blobs of another image than the requested one.
    fetch(["v3"])
    _, output = depot_release("v2", 201, expect=2)
    assert "did not bring its manifest" in output
    # A member that is not a blob.
    machine.succeed(f"rm -rf {BLOBS} && mkdir {BLOBS} && echo x >{BLOBS}/evil")
    _, output = depot_release("v2", 201, expect=2)
    assert "expected only regular files" in output
    assert depot_state() == before
    assert served(8202) == "v1"
    machine.fail(f"podman image exists {API}@{API_DIGESTS['v2']}")

with subtest("a release that leaves out a layer the host lacks asks for every layer"):
    before = depot_state()
    # The host holds every layer but v4's site layer, from the images of unit shop, and
    # podman reuses those, so the release must leave out v4's own layers.
    fetch(["v4"], held=["v4"])
    result, output = depot_release("v4", 202, expect=1)
    assert result["message"].startswith("incomplete delivery: "), result["message"]
    assert depot_state() == before
    machine.fail(f"podman image exists {API}@{API_DIGESTS['v4']}")

with subtest("a release that leaves out the layers the host holds"):
    fetch(["v2"], held=["v1"])
    v1_layers = machine.succeed(f"cat {HELD}").split()
    sent = machine.succeed(f"ls {BLOBS}").split()
    assert v1_layers
    assert not {layer.removeprefix("sha256:") for layer in v1_layers} & set(sent)
    result, _ = depot_release("v2", 203)
    assert result["result"] == "released"
    assert served(8201) == "v2"
    data = depot_state()
    assert data["apps"]["api"]["slot"] == "blue"
    assert data["apps"]["api"]["previous"]["digest"] == API_DIGESTS["v1"]

with subtest("a rollback and a reconcile use the kept images without the registry"):
    machine.succeed("systemctl stop docker-registry.service")
    result, _ = depot("rollback", 0, event="workflow_dispatch", run_id=204)
    assert result["result"] == "rolled-back"
    assert served(8202) == "v1"
    wait_stopped("podman-api-blue.service")
    machine.succeed("systemctl stop podman-api-green.service")
    machine.succeed("systemctl restart app-release-depot.service")
    assert served(8202) == "v1"
    machine.succeed("systemctl start docker-registry.service")
    # The unit counts as started before the registry listens.
    machine.wait_for_open_port(5000)

with subtest("the image prune keeps the images that releases own"):
    # The images of one version share their ID across repositories, and no unit runs v4.
    machine.succeed(
        "skopeo copy --quiet --src-tls-verify=false"
        f" docker://{API}:v4 containers-storage:localhost/stray:v4"
    )
    machine.succeed("systemctl start app-release-image-prune.service")
    machine.fail("podman image exists localhost/stray:v4")
    for image in ("v1", "v2"):
        machine.succeed(f"podman image exists {API}@{API_DIGESTS[image]}")
    for image in ("v2b", "v3"):
        machine.succeed(f"podman image exists localhost:5000/owner/web@{DIGESTS[image]['web']}")
