# Vendor image updates

A vendor image is a third-party container, or a fork of one. Every update is a reviewed pull request that changes only a manifest of digests, deployed with the host. The implementation is [`infra/vendor`](https://github.com/davidvornholt/personal-infra/tree/main/infra/vendor) in davidvornholt/personal-infra, with the workflows `vendor-images.yml` and `vendor-completion.yml`. Copy it for another host repository.

- The manifest is the only place an image is pinned, as `repository@sha256:digest`, and every deployed reference is derived from it.
- Prefer the official publisher. A fork needs a recorded reason and an owner who keeps it current.
- Prefer stable release tags. When upstream has only a moving tag, record that, and resolve it to a digest in each proposal.
- Images published as one release, such as Immich's server and machine learning, are one family and update in one pull request. A database or cache with its own versions is a family of its own, unless upstream declares a joint version.
- Discovery resolves every image of a family before it writes anything. Any failure fails the run, so a broken lookup never looks like "no update".
- There is no automatic merge. A person reads the release notes and checks migrations and compatibility with backups.
- A new candidate closes an older one of its family only when its release is provably newer under the declared version policy, or for a moving tag, when it holds the digests the tag names now. Anything else stays open. A closed candidate is never recreated or deployed, even if reopened.
- An update is complete only when the changed hosts run the new digests and are healthy. Roll back with a new reviewed manifest change to the old digests.
