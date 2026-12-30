# Releasing

New versions go to npm from this repository, through the workflow
[`release.yml`](../.github/workflows/release.yml). No npm password, token or passkey is stored or needed for
it: npm trusts this one workflow ([trusted publishing](https://docs.npmjs.com/trusted-publishers)) and gives
it a token that is valid for a short time and one package.

## Stop all publishing at once

Switch the workflow off, and cancel a release that is running:

```sh
gh workflow disable release.yml --repo GridWork-dev/caisson
gh run list --all --workflow release.yml --repo GridWork-dev/caisson --json databaseId,status \
  --jq '.[] | select(.status != "completed") | .databaseId' |
  while read -r id; do gh run cancel "$id" --repo GridWork-dev/caisson; done
```

After the first line nothing new starts, and nobody has to approve or merge anything. A release that is running
reads the switch again before each package and stops. The other lines end that release right away.
Without a Terminal: Actions, "release", the menu with the three dots, "Disable workflow". Then open the running
release there and choose "Cancel workflow".

What can still arrive at npm is an upload that had begun already, up to five at once. Nobody can take back a
version that npm has accepted.

**Who may use it.** Everybody who may write to this repository may stop publishing, at any time and without
asking first. Only the owner switches it on again, or the person or program that runs the releases for the
owner, and only when the reason for the stop is known. GitHub does not check that second rule: it lets everybody
with write access do both.

To switch it on again: `gh workflow enable release.yml --repo GridWork-dev/caisson`.

## A release

1. Raise the versions with `bun tooling/scripts/version-packages.ts`, which uses the changesets. In the same pull
   request correct three places for each package that goes out: the heading in its `CHANGELOG.md` and the status in
   its `README.md` no longer say "not released yet", and the main [README](../README.md#what-is-on-npm) lists it as
   published.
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
4. Open a pull request. Somebody who wrote none of it reads the exact commit. Whoever runs the release then
   writes the answer into a comment of the pull request, on a line of its own:

   ```text
   Approved for release: <the full id of the commit that was read>, read by <name>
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
- the commit is the one that was given, it is the newest one on `main`, and the workflow runs from `main`,
- `ci` and `security` are finished and green on exactly this commit, started by the push to `main`,
- a merged pull request brought it, a commit with the same files was approved there, and no word of the
  reader's name stands among the authors of the pull request,
- the list names only packages in [`names.json`](../tooling/release/names.json), and npm knows them,
- each version is a large enough step for its change. Below 1.0.0 a change that breaks something needs at
  least a new second number.

Then it builds and packs in a job that has no right to publish. The job that npm trusts installs nothing. It
compares every file with the list, asks npm what it has, and uploads in groups: a package waits until npm shows
everything it needs. Directly before each upload npm is asked again for that, and whether a higher version has
appeared. npm checks each version first, usually for about five minutes, and the workflow waits up to 30 minutes
for each group. Each version gets a statement about where it was built (provenance), and counts as published only
when npm shows that. At the end all versions are installed in an empty folder, once with npm and once with Bun.

The summary has a line for each package to copy: name, version, commit, what changed.

Whether somebody has to approve the job that publishes is a setting of the environment `npm` on GitHub
("Required reviewers"). The workflow is the same either way. That approval has to come within six hours after the
start, because the checks count no longer than that.

**If it stops**, read the reason in the log and start a new release. Starting only the job that publishes again
does not work, because its check may be out of date by then. If `main` has moved on, the newest commit there needs
an approval of its own. Versions that npm has are compared and skipped, never uploaded twice. When npm says that
it has a version already, that alone proves nothing: npm has to show the reviewed contents. If npm took a version
but does not show it for more than an hour, npm may be holding it back: look for a message from npm.

**One reason is different.** If the log says that npm shows a version without its provenance, do not start again.
Somebody has to look at that version on npm first, because a new start could take it for one that was published by
hand.

## What it cannot see

- **Who read the commit.** The line about the reader comes from whoever runs the release. The login only shows that
  the comment came from the owner's account, and says nothing about the reader.
- **A change that nobody named.** It takes the size of a change from the list, and from the headings that
  changesets writes into a changelog. If neither says that something breaks, neither does the workflow. A
  changeset that is still waiting stops the release.
- **Somebody who may write to `main`.** They can change these checks.

It cannot take a version back: publish a higher one. It publishes no pre-releases.

## A package for the first time

A new package is a decision of the owner, who publishes its first version by hand. After that a reviewed pull
request adds it to `names.json`.

npm has to be told two things once for each package. The owner of the packages does that with one script,
`tooling/release/trust.zsh`:

- **Step 1:** this workflow may publish the package.
- **Step 2:** no token may publish it any more ("Require two-factor authentication and disallow tokens" on npm's
  website). The owner can still publish by hand with a passkey.

`kernel` goes first and alone, because most of the others need it and because it shows whether npm accepts the
workflow:

1. Merge the list of a release that holds only `kernel`. Do not start the release yet.
2. Run `zsh tooling/release/trust.zsh`. It does step 1 for `kernel`.
3. Start the release. If npm refuses it, the owner can still publish `kernel` by hand.

Then the others, all in one go:

1. Merge their list. Do not start the release yet.
2. Run the script again. It asks npm whether `kernel` came from the workflow. If so, it does step 2 for `kernel`
   and both steps for all the others. If not, it does only step 1 for them.
3. Start the release. If step 2 is still open for the others, run the script once more when they are out.

Do this on the day of the release, because npm lets a setup expire when no release has worked within two days.
The script shows what it will do before it asks, and says at the end which step is done for which package. After a
stop, run it again. It signs in to npm only for itself and signs out again at the end. It does nothing for a package
that npm does not know. If npm trusts something else for a package already, the script leaves that alone and adds
nothing: the owner has to look at it on npm's website. A package that comes later goes the same way as "the others".

The environment `npm` has to exist on GitHub before, with `main` as its only branch.

## Warnings on old versions

npm has no trusted publishing for `npm deprecate`. The owner of the packages sets a warning by hand and
confirms it with their second factor.
