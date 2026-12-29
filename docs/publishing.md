# Publishing Diff This

Extension id: `gvastethecreator.diff-this`.

Publication is a separate, explicitly authorized step. Building or validating a release candidate does not authorize Marketplace/Open VSX publication, tags, releases, or branch deletion.

## Release candidate gate

1. Run `pnpm install --frozen-lockfile`.
2. Run `pnpm run quality`.
3. Run desktop integration on VS Code 1.90 and current stable.
4. Run `pnpm run test:web`.
5. Run `pnpm run vsix` and `pnpm run inspect:vsix`.
6. Run `pnpm run test:vsix` against the final bytes.
7. Confirm `docs/PDR.md` matches the portfolio PDR byte-for-byte.
8. Review the real runtime preview, icon alpha, changelog, license, and security notes.

## GitHub Actions

Publish to Marketplace and Open VSX. A push to `main` runs CI. Start **Actions → Release** on `main` for an approved candidate.

| Input | What runs |
| --- | --- |
| `artifact-only` (default) | Build and test the VSIX. Download `diff-this-candidate` and check its SHA-256 before approval. |
| `github-release` | After approval, use the candidate for this commit or build if none exists. Create the GitHub release once and sync the stores in the same job. |
| `sync-stores` | Download the existing GitHub release and publish only missing versions. |
| `verify-stores` | Compare each public VSIX with the GitHub download. No uploads. |
| `verify-access` | Verify the same downloads and exchange the GitHub identity with each store. No uploads. |

Publishing a stable GitHub release from a draft also triggers the sync. Attach the original VSIX, its `.sha256` file and `release-artifact.json` before publishing. The `vX.Y.Z` tag must point to the candidate commit on `main`. A draft or prerelease does not publish to stores.

A matching version is a successful no-op. A different checksum, an unknown listing or a registry error fails the job. Resolve the cause before running `sync-stores`. Never move a tag or replace published files.

### Trusted publishing

Register `gvastethecreator` as the GitHub owner, `vscode-diff-this` as the repository, `release.yml` as the workflow and `github-release` as the environment in [Marketplace → Trusted Publishing](https://marketplace.visualstudio.com/manage/publishers/gvastethecreator). In [Open VSX → Trusted Publishers](https://open-vsx.org/user-settings/trusted-publishers), select GitHub Actions and use the same fields with namespace `gvastethecreator` and extension `diff-this`.

Limit the `github-release` environment to the `main` branch and `v*.*.*` release tags. Run `verify-access` after setup. The workflow uses short-lived OIDC credentials. It needs no personal tokens.

## Public check

Install each public download, run all five comparison commands, and record the listing URLs and artifact hashes.

## Rollback

Prefer a forward patch. Do not rewrite a public tag or replace bytes under an existing version.
