{ lib, nixpkgsPath }:
let
  worker = {
    imageRepository = "ghcr.io/owner/worker";
    health.command = "true";
  };
  recreate = worker // {
    strategy = "recreate";
  };
  unit = apps: {
    repository = "owner/shop";
    inherit apps;
  };
  cases = [
    {
      name = "distinct owners";
      units = {
        shop = unit { web = worker; };
        second = unit { jobs = recreate; };
      };
      errors = [ ];
    }
    {
      name = "duplicate app and local tag ownership";
      units = {
        shop = unit { web = worker; };
        second = unit { web = worker; };
      };
      errors = [
        "app names/local image tags collide: web used by second/web, shop/web"
        "container names collide: web-blue used by second/web/blue, shop/web/blue; web-green used by second/web/green, shop/web/green"
      ];
    }
    {
      name = "recreate alias overlaps a blue-green slot";
      units.shop = unit {
        web = worker;
        jobs = recreate // {
          containerName = "web-blue";
        };
      };
      errors = [
        "container names collide: web-blue used by shop/jobs/current, shop/web/blue"
      ];
    }
    {
      name = "duplicate recreate aliases";
      units = {
        shop = unit {
          jobs = recreate // {
            containerName = "shared";
          };
        };
        second = unit {
          tasks = recreate // {
            containerName = "shared";
          };
        };
      };
      errors = [
        "container names collide: shared used by second/tasks/current, shop/jobs/current"
      ];
    }
    {
      name = "delivered unit with a registry login";
      units.shop = unit { web = worker; } // {
        imageDelivery = "ssh";
        registryAuthFile = "/run/auth.json";
      };
      errors = [ ];
      unitErrors = [
        "services.appRelease.units.shop: a unit with imageDelivery = \"ssh\" never pulls, so it takes no registryAuthFile."
      ];
    }
    {
      name = "reconcile service overlaps a refresh service";
      units = {
        shop = unit { web = worker; };
        shop-refresh = unit { jobs = recreate; };
      };
      errors = [
        "release service names collide: app-release-shop-refresh used by shop/refresh, shop-refresh/reconcile"
      ];
    }
  ];
  evaluate =
    units: services:
    import "${nixpkgsPath}/nixos/lib/eval-config.nix" {
      system = "x86_64-linux";
      modules = [
        ./module.nix
        {
          system.stateVersion = "26.05";
          boot.loader.grub.enable = false;
          fileSystems."/" = {
            device = "none";
            fsType = "tmpfs";
          };
          virtualisation.podman.enable = true;
          services.appRelease = {
            enable = true;
            inherit units;
          };
          systemd.services = services;
        }
      ];
    };
  check =
    case:
    let
      evaluated = evaluate case.units { };
      errors = failedAssertions evaluated;
      expected =
        map (message: "services.appRelease: ${message}.") case.errors ++ case.unitErrors or [ ];
    in
    lib.assertMsg (errors == expected) (
      "app-release module assertions (${case.name}): expected ${builtins.toJSON expected}, got ${builtins.toJSON errors}"
    );
  migratingUnits = {
    shop = unit {
      web = worker;
      jobs = recreate;
    }
    // {
      migration = {
        service = "shop-migrate.service";
        app = "web";
      };
    };
  };
  failedAssertions =
    evaluated: map (assertion: assertion.message) (
      builtins.filter (assertion: !assertion.assertion) evaluated.config.assertions
    );
  # The module sets restartIfChanged on the migration service, which must not hide that
  # the host never defined it.
  undefinedMigration =
    let
      errors = failedAssertions (evaluate migratingUnits { });
      expected = [
        "services.appRelease.units.shop: migration.service must be defined in systemd.services."
      ];
    in
    lib.assertMsg (errors == expected) (
      "app-release module assertions (undefined migration service): expected ${builtins.toJSON expected}, got ${builtins.toJSON errors}"
    );
  # A reconcile waits for a starting worker unit it stops, so that unit must not run a
  # container that drains.
  workerNotify =
    let
      errors = failedAssertions (
        evaluate {
          shop = unit {
            worker = worker // {
              retireWithoutWaiting = true;
              container.podman.sdnotify = "healthy";
            };
          };
        } { }
      );
      expected = [
        "services.appRelease.units.shop.apps.worker: retireWithoutWaiting needs the default container.podman.sdnotify = \"conmon\". With another mode the unit stays activating while its container runs, and a reconcile that stops it during host activation waits for the whole drain. Remove the sdnotify setting or retireWithoutWaiting."
      ];
    in
    lib.assertMsg (errors == expected) (
      "app-release module assertions (worker sdnotify): expected ${builtins.toJSON expected}, got ${builtins.toJSON errors}"
    );
  # Generated units: every container prepares its own image tag before it starts and stops
  # cleanly after SIGTERM, and host switches leave the migration service to releases.
  generated =
    let
      services =
        (evaluate migratingUnits {
          shop-migrate = {
            script = "true";
            serviceConfig.Type = "oneshot";
          };
        }).config.systemd.services;
      prepares =
        service: command:
        builtins.any (lib.hasSuffix "/bin/app-release prepare ${command}") (
          lib.toList services.${service}.serviceConfig.ExecStartPre
        );
      stopsCleanly =
        service: builtins.elem "143" (lib.toList services.${service}.serviceConfig.SuccessExitStatus);
    in
    lib.assertMsg (
      prepares "podman-web-blue" "shop web blue"
      && prepares "podman-web-green" "shop web green"
      && prepares "podman-jobs" "shop jobs"
      && builtins.all stopsCleanly [
        "podman-web-blue"
        "podman-web-green"
        "podman-jobs"
      ]
      && !services.shop-migrate.restartIfChanged
      && services.podman-web-blue.serviceConfig.ExecCondition == [ ]
    ) "app-release module: generated container or migration units are missing their activation settings";
  # A delivered unit keeps its previous release for rollbacks, which podman image prune
  # --all would remove, so the module brings its own prune and refuses the usual one. Its
  # containers skip starting before the first release brings their image.
  delivered = {
    shop = unit { web = worker; } // {
      imageDelivery = "ssh";
    };
  };
  prunes =
    let
      evaluated = evaluate delivered { };
      errors = failedAssertions (
        evaluate delivered { podman-image-prune.script = "podman image prune --all --force"; }
      );
      expected = [
        "services.appRelease: units with imageDelivery = \"ssh\" keep their previous release on the host for rollbacks, and the podman-image-prune service would remove it. Remove that service; the module runs app-release-image-prune instead."
      ];
      services = evaluated.config.systemd.services;
    in
    lib.assertMsg (
      failedAssertions evaluated == [ ]
      && lib.hasSuffix "/bin/app-release prune" services.app-release-image-prune.serviceConfig.ExecStart
      && evaluated.config.systemd.timers.app-release-image-prune.timerConfig.OnCalendar == "daily"
      && !((evaluate migratingUnits { }).config.systemd.services ? app-release-image-prune)
      && errors == expected
      && builtins.all (lib.hasSuffix "/bin/app-release ready shop web blue") (
        lib.toList services.podman-web-blue.serviceConfig.ExecCondition
      )
      && services.podman-web-blue.serviceConfig.ExecCondition != [ ]
    ) "app-release module: delivered units must bring app-release-image-prune, refuse podman-image-prune, and condition their containers, got ${builtins.toJSON errors}";
in
builtins.all check cases && undefinedMigration && workerNotify && generated && prunes
