# Releasing Proctor

Merge the open `chore: release` PR when you want to ship everything on `main`.
[Release](https://github.com/valuin/proctor/actions/workflows/publish.yml) proposes a patch
after a change to shipped code, package manifests or build inputs passes CI. Later changes
on `main` go into the same release. Docs and tests alone do not request a release.

The PR updates the CLI, both exact optional dependency pins, both Windows packages,
the Rust crate and both lockfiles. For a minor or major release, edit the same six files
in the PR before merging. Any stable version increase on `main` starts publication.

1. Linux and macOS run type checks, tests and the compiled CLI. Windows tests x64 and
   cross-builds arm64. Linux also tests the Rust crate.
2. CI packs all three tarballs from that run. Only the publish job can request an npm OIDC token.
   It verifies the package names, versions, Windows architectures and CLI pins before publishing.
3. npm receives x64, arm64 and then the CLI. CI checks the registry digest after each upload.
   GitHub tags the tested commit and generates release notes once all three match.

## Recovery

Use **Re-run failed jobs** to reuse the original `npm-packages` artifact. An identical
published tarball is skipped. A different digest or a newer latest version stops publication.
Do not rebuild a partially published release. A new Windows build can have different bytes.

For the first release of a version already on `main`, use **Run workflow** on `main`.
The default `dry-run` checks unpublished packages without write access. Choose `publish`
to ship that version, or `propose` to request the next patch. If you close a release PR,
delete its branch before requesting the same version again. CI never force-pushes it.

## One-time npm setup

Each package must exist on npm. A maintainer with 2FA and npm 11.15+ can register
[trusted publishing](https://docs.npmjs.com/trusted-publishers/) from a terminal.
Leave the GitHub environment blank. No npm secret is needed in GitHub.

```sh
npm login
for pkg in @valuinn/proctor-win32-x64 @valuinn/proctor-win32-arm64 @valuinn/proctor; do
  npm trust github "$pkg" --repo valuin/proctor --file publish.yml --allow-publish --yes || break
done
```

Run the first publish promptly after registration. GitHub Actions also needs permission
to create pull requests. The workflow leaves approval and merging to a maintainer.
