# Releasing

New versions go to npm from this repository, through the workflow
[`release.yml`](../.github/workflows/release.yml). No npm password, token or passkey is stored or needed for
it: npm trusts this one workflow ([trusted publishing](https://docs.npmjs.com/trusted-publishers)) and gives
it a token that is valid for a short time and one package.

## Stop all publishing at once

```sh
gh workflow disable release.yml --repo GridWork-dev/caisson
```

Nothing new starts after that, and nobody has to approve or merge anything. A release that is running reads
this again before each package and stops. A package that is on its way to npm in that moment still arrives.
Without a Terminal: Actions, "release", the menu with the three dots, "Disable workflow".

To allow it again: `gh workflow enable release.yml --repo GridWork-dev/caisson`.

## A release

1. Raise the versions with `bun tooling/scripts/version-packages.ts`, which uses the changesets.
2. In a fresh clone of that branch, build and write the list:

   ```sh
   bun install --frozen-lockfile
   bunx turbo run build --filter='./packages/*' --force
   bun tooling/release/pack.ts /tmp/packages --write
   ```

   [`release.json`](../tooling/release/release.json) then holds the versions that npm does not have, with the
   checksums of the packed files. Names after `--write` choose the packages. A package that changed but still
   has its old version is named and left out.

3. Say in the list for each package what changed (`what`, one line) and how much (`change`): `major` if
   something breaks, `minor` for something new, `patch` for a repair.
4. Open a pull request. Somebody who did not write it reads the exact commit and says so in a comment of the
   pull request, on a line of its own:

   ```text
   Approved for release: <the full id of the commit that was read>
   ```

   A branch that is behind `main` has to be updated before that, because the commit on `main` must hold the
   same files.

5. Merge it. When `ci` and `security` are green on `main`, start the release with the id of the new commit:

   ```sh
   gh workflow run release.yml --ref main -f commit=<the full id of the commit on main>
   ```

## What the workflow checks by itself

Before anything is built:

- the stop switch,
- the commit is the one that was given, it is on `main`, and the workflow runs from `main`,
- `ci` and `security` are finished and green on exactly this commit,
- a merged pull request brought it, and a commit with the same files was approved there,
- the list names only packages in [`names.json`](../tooling/release/names.json), and npm knows them,
- each version is a large enough step for its change. Below 1.0.0 a change that breaks something needs at
  least a new second number.

Then it builds and packs in a job that has no right to publish. The job that npm trusts installs nothing. It
compares every file with the list, asks npm what it has, and uploads in groups: a package waits until npm shows
everything it needs, and npm is asked for that again directly before each upload. npm checks each version first, usually for about five minutes, and the workflow waits up
to 30 minutes for each group. Each version gets a statement about where it was built (provenance). At the end
all versions are installed in an empty folder, once with npm and once with Bun.

The summary has a line for each package to copy: name, version, commit, what changed.

Whether somebody has to approve the job that publishes is a setting of the environment `npm` on GitHub
("Required reviewers"). The workflow is the same either way.

**If it stops**, read the reason in the log and start it again. Versions that npm has are compared and
skipped, never uploaded twice. When npm says that it has a version already, that alone proves nothing: npm has to
show the reviewed contents. If npm took a version but does not show it for more than an hour, npm may be
holding it back: look for a message from npm.

## What it cannot see

- **Who wrote the approval.** It counts only comments by the login that owns the repository, but it cannot
  tell which person or program used that login.
- **A change that nobody named.** It takes the size of a change from the list, and from the headings that
  changesets writes into a changelog. If neither says that something breaks, neither does the workflow. A
  changeset that is still waiting stops the release.
- **Somebody who may write to `main`.** They can change these checks.

It cannot take a version back: publish a higher one. It publishes no pre-releases.

## A package for the first time

A new package is a decision of the owner, who publishes its first version by hand. After that a reviewed pull
request adds it to `names.json`.

npm has to be told once for each package that it may trust this workflow. The owner of the packages does that
on the day of a release, because npm lets a setup expire when no release has worked within two days:

1. Merge the list of the release. Do not start it yet.
2. Run `zsh tooling/release/trust.zsh`. It shows what it will do, and asks. It does nothing for a package that
   npm does not know, and it leaves setups alone that are there.
3. Start the release.
4. When it is out, run the same script again. It then tells npm to take these packages from no token any more.

The environment `npm` has to exist on GitHub before, with `main` as its only branch.

## Warnings on old versions

npm has no trusted publishing for `npm deprecate`. The owner of the packages sets a warning by hand and
confirms it with their second factor.
