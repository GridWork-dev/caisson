#!/bin/zsh
emulate -LR zsh
setopt pipefail
umask 077

# For the owner of the packages on npm, on their own computer. It reads the list of the next release
# (release.json on main) and does up to two steps for each package on it:
#
#   step 1  tells npm that the release workflow may publish it
#   step 2  tells npm to take it from no token any more
#
# Step 2 waits until the first package, kernel, has gone out through the workflow, because only that proves
# that the workflow works. From then on both steps are done in one start, and step 2 for kernel as well.
# Publishing by hand with a passkey stays possible all the time. A package that npm does not know gets nothing.
#
#   zsh trust.zsh
#
# Run it on the day of the release: npm lets a setup expire if no release works within two days. npm stores
# the name of the repository, so this works only when the public repository has its final name,
# GridWork-dev/caisson. It stops before it asks npm anything if that is not so yet.
#
# It shows what it will do, and asks. It never changes or deletes a setup that is there, and it can be
# started again at any time. The npm on this computer and its settings stay as they are: this script signs in
# only for itself, in a temporary folder, and signs out again at the end.
repo=GridWork-dev/caisson
repo_id=1516272663
workflow=release.yml
environment=npm
kernel=@caisson-sh/kernel
npm_version=11.21.3 # of 18 November 2026
registry=https://registry.npmjs.org
github=https://api.github.com

# Say what is done for each package, also after a stop in the middle.
typeset -a names
typeset -A one two # the two steps for each package: OPEN, done, set up earlier, later or -
begun=0
result() {
  (( begun )) || return 0
  local name
  print -r -- '
Step 1: the release workflow may publish it. Step 2: no token may publish it any more.'
  for name in $names; do
    if [[ ${one[$name]} == - ]]; then
      print -r -- "  $name: step 2 ${two[$name]}"
    else
      print -r -- "  $name: step 1 ${one[$name]}, step 2 ${two[$name]}"
    fi
  done
}

stop() {
  result
  print -ru2 -- "$1"
  print -ru2 -- 'You can start this again at any time. What is done stays as it is.'
  exit 1
}

for program in curl mktemp node npx sed; do
  command -v $program >/dev/null || stop "Missing: $program. Install the LTS version of Node.js from https://nodejs.org and open a new Terminal window."
done
node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 9) ? 0 : 1)' ||
  stop 'This needs Node.js 22.9 or newer: install the LTS version from https://nodejs.org.'
tmp=$(mktemp -d "${${TMPDIR:-/tmp}%/}/trust.XXXXXXXX") || exit 1
trap 'rm -rf -- "$tmp"' EXIT
cd -- "$tmp" || exit 1 # so that npm reads no settings of a project
# npm's settings, sign-in and cache for this script alone.
export npm_config_userconfig="$tmp/npmrc" npm_config_cache="$tmp/cache"

run_npm() { npx --yes "npm@$npm_version" "$@" --registry "$registry" }

# npm's reason, without account names, mail addresses, tokens and the private part of a link.
show_errors() {
  sed -E -e 's#-/(user|org)/[^/[:space:]]+#-/\1/...#g' -e 's#[^/[:space:]]+@([A-Za-z0-9-]+\.)+[A-Za-z]{2,}#...#g' \
    -e 's#npm_[A-Za-z0-9]+#npm_...#g' -e 's#(https?://[^?[:space:]]*\?)[^[:space:]]*#\1...#g' "$tmp/errors" >&2
}

# Run npm and keep its answer in $answer. npm asks for the passkey only when it writes to the screen, so
# in that case the same command runs once more on the screen, and $on_screen is 1 instead.
ask_npm() {
  sleep 2 # npm asks for this between two calls
  on_screen=0
  answer=$(run_npm "$@" --json </dev/null 2>"$tmp/errors") && return 0
  [[ "$(<"$tmp/errors")" == *'code EOTP'* ]] || return 1
  print -r -- '
npm asks for your passkey. Press Enter and confirm in the browser.
IMPORTANT: choose there to skip the question for the next 5 minutes. Otherwise npm asks for every package.
'
  on_screen=1
  run_npm "$@" 2>"$tmp/errors"
}

# Read npm's answer into $state: none, right, other, or "right other" if there is more than ours.
read_answer() {
  state=$(print -r -- "$answer" | node -e '
    const [repository, file, environment] = process.argv.slice(1);
    const text = require("node:fs").readFileSync(0, "utf8");
    // npm prints one JSON object after the other.
    const setups = text.split(/^(?=\{)/m).filter((part) => part.trim() !== "").map((part) => JSON.parse(part));
    const right = (s) => s.type === "github" && s.repository === repository && s.file === file &&
      s.environment === environment && s.permissions?.includes("createPackage");
    const found = [setups.some(right) && "right", !setups.every(right) && "other"];
    console.log(found.filter(Boolean).join(" ") || "none");
  ' "$repo" "$workflow" "$environment") || stop "npm's answer for $1 could not be read."
}

# Which setup does npm have for a package?
look() {
  ask_npm trust list "$1" || { show_errors; stop "npm did not say what is set up for $1."; }
  if (( on_screen )); then
    answer=$(run_npm trust list "$1" --json </dev/null 2>"$tmp/errors") || {
      show_errors
      stop 'npm asked again. On its page, choose to skip the question for the next 5 minutes, then start again.'
    }
  fi
  read_answer "$1"
}

read_github() {
  curl -q -sS --fail --max-time 20 -H 'Accept: application/vnd.github.raw+json' "$github/repos/$repo$1" 2>"$tmp/errors" ||
    { show_errors; stop "GitHub did not answer, or this is not public there yet: $repo$1. If the repository is still being moved to that name, wait for that."; }
}

# The window was closed. The system may tell that only to the first program in it, so pass it on to all of them:
# they are one process group. What is still there after ten seconds is ended the hard way.
gone=0
closed() {
  trap '' HUP
  gone=1
  exec </dev/null >/dev/null 2>&1 # nobody can read it any more
  local -a others
  kill -HUP 0
  for i in {1..20}; do
    sleep 0.5
    others=(${$(pgrep -g 0):#$$})
    (( ${#others} )) || return 0
  done
  kill -KILL $others
}

# The work runs in a shell of its own, down to the closing bracket. The one around it ignores Ctrl-C, and hears at
# once when the window is closed. So it always signs out again and deletes the folder.
setopt posix_traps # otherwise zsh ends the ignoring in each shell inside, also in the one that signs out
setopt traps_async # do not wait for npm first
trap '' INT TERM
trap closed HUP
(
setopt no_traps_async
trap 'trap "" INT; result; exit 130' INT
trap 'exit 143' TERM

# 1. Is GitHub ready? Otherwise the first release cannot work, and the setup would expire.
read_github '' | node -e '
  const repo = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  process.exit(repo.id === Number(process.argv[1]) && !repo.archived && !repo.private ? 0 : 1);
' "$repo_id" || stop "$repo on GitHub is archived, not public or still the repository that had this name before. Wait until the move is finished."
not_limited="The environment $environment on GitHub is not limited to exactly one branch, main. That has to change first."
read_github "/environments/$environment" | node -e '
  const { deployment_branch_policy: limit } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  process.exit(limit?.custom_branch_policies === true && limit.protected_branches === false ? 0 : 1);
' || stop "$not_limited"
# A tag can be called main too.
read_github "/environments/$environment/deployment-branch-policies" | node -e '
  const { total_count: count, branch_policies: [rule] } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  process.exit(count === 1 && rule.name === "main" && rule.type === "branch" ? 0 : 1);
' || stop "$not_limited"
read_github "/contents/.github/workflows/$workflow?ref=main" >/dev/null

# 2. What is public on npm? One line for each package: name, version, step 1, step 2.
rows=(${(f)"$(read_github '/contents/tooling/release/release.json?ref=main' | node -e '
  const [registry, kernel] = process.argv.slice(1);
  const list = Object.entries(JSON.parse(require("node:fs").readFileSync(0, "utf8")));
  const ask = async (page) => {
    const answer = await fetch(`${registry}/${page}`, { signal: AbortSignal.timeout(20000) });
    if (answer.status === 404) return undefined;
    if (!answer.ok) throw new Error(`npm answered ${answer.status}`);
    return answer.json();
  };
  const latest = async (id) => (await ask(`-/package/${id}/dist-tags`))?.latest;
  const cameFromWorkflow = (page) => page?._npmUser?.trustedPublisher?.id === "github";
  const steps = async (id, version, proven) => {
    if (!(await latest(id))) return "unknown -";
    const out = await ask(`${id}/${version}`);
    if (!out) return proven ? "OPEN OPEN" : "OPEN later";
    return cameFromWorkflow(out) ? "- OPEN" : "by-hand -";
  };
  (async () => {
    if (!list.length) throw new Error("the list is empty");
    const id = kernel.replace("/", "%2f");
    const version = await latest(id);
    const proven = version !== undefined && cameFromWorkflow(await ask(`${id}/${version}`));
    if (proven && !list.some(([name]) => name === kernel)) list.unshift([kernel, { version }]);
    for (const [name, { version }] of list) {
      if (!/^@caisson-sh\/[a-z0-9-]+$/.test(name) || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error("wrong entry");
      console.log(name, version, await steps(name.replace("/", "%2f"), version, proven));
    }
  })().catch((error) => { console.error(error.message); process.exit(1); });
' "$registry" "$kernel")"}) && (( ${#rows} )) || stop 'The list of the next release, or what npm has of it, could not be read.'

print -r -- 'Step 1 tells npm that the release workflow may publish a package.
Step 2 tells npm to take it from no token any more. By hand with a passkey stays possible.
'
for row in $rows; do
  parts=(${=row})
  name=${parts[1]}
  version=${parts[2]}
  case "${parts[3]} ${parts[4]}" in
    'OPEN OPEN') print -r -- "  $name $version: step 1 and step 2" ;;
    'OPEN later') print -r -- "  $name $version: step 1" ;;
    '- OPEN') print -r -- "  $name: step 2. $version came from the workflow" ;;
    by-hand*) print -r -- "  $name: nothing. $version is out already"; continue ;;
    *) print -r -- "  $name: nothing. npm does not know this package"; continue ;;
  esac
  names+=($name)
  one[$name]=${parts[3]}
  two[$name]=${parts[4]}
done
(( ${#names} )) || { print -r -- 'There is nothing to do.'; exit 0; }
[[ "${(v)two}" != *later* ]] || print -r -- "
Step 2 waits until $kernel has gone out through the workflow. The next start after that does it."

# 3. Ask, sign in, and do it.
print -r -- "
The workflow is $workflow in github.com/$repo, and only in its protected environment \"$environment\".
Nothing is published now."
print -n -- 'Type yes to tell npm that: '
IFS= read -r reply
[[ "$reply" == yes ]] || stop 'Nothing was changed.'
print -r -- 'First sign in to npm with the account that owns the packages. A browser page opens.'
run_npm login || stop 'Not signed in.'

made= # when the first setup of this start was made
begun=1
for name in $names; do
  print -r -- "  $name ..."
  look $name
  [[ $state != *other ]] || print -r -- "  $name: another setup is there. It stays as it is."
  if [[ ${one[$name]} == OPEN ]]; then
    if [[ $state == none ]]; then
      : ${made:=$(node -p 'Date.now()')}
      if ask_npm trust github $name --file $workflow --repo $repo --env $environment --allow-publish --yes; then
        if (( on_screen )); then look $name; else read_answer $name; fi
        [[ $state != right* ]] || one[$name]=done
      else
        show_errors
      fi
    elif [[ $state == right* ]]; then
      one[$name]='set up earlier'
    fi
  fi
  if [[ ${two[$name]} == OPEN ]]; then
    # Only with the right setup there now. Otherwise nobody but the owner by hand could publish it.
    if [[ $state != right* ]]; then
      print -r -- "  $name: no step 2, because the setup for the release workflow is not there."
    # npm's website calls this "Require two-factor authentication and disallow tokens". npm does not say
    # whether it is set already, so it is set again after a stop. That changes nothing.
    elif ask_npm access set mfa=publish $name; then
      two[$name]=done
    else
      show_errors
    fi
  fi
done

# 4. The result.
[[ "${(v)one} ${(v)two}" != *OPEN* ]] || stop 'Not everything is done: see OPEN above.'
result
print -r -- '
Everything is done that can be done now.'
[[ "${(v)one}" != *done* ]] || print -r -- "
The release has to work before $(node -p 'new Date(Number(process.argv[1]) + 47 * 3600e3).toLocaleString("en-GB", { dateStyle: "full", timeStyle: "short" })' "$made"). Otherwise npm lets the new setups expire."
[[ "${(v)one}" != *earlier* ]] || print -r -- '
npm does not say whether a setup from earlier has expired. If the release says that npm does not accept it, delete
that setup at https://www.npmjs.com/package/<name>/access and start this again.'
)
code=$?
trap '' HUP
(( ! gone )) || code=129 # the real one can get lost while closed() runs

# 5. However that ended: sign out again and delete the folder.
if [[ -s "$tmp/npmrc" && "$(<"$tmp/npmrc")" == *_authToken=* ]]; then
  print -r -- '
Signing out of npm again.'
  # As a job of its own, because npm would end at a second Ctrl-C.
  (setopt monitor; run_npm logout --fetch-retries 0 --fetch-timeout 20000 </dev/null >/dev/null 2>&1 & wait $!) ||
    print -ru2 -- 'npm did not confirm that. This sign-in is not stored any more, and it ends by itself after two hours.'
fi
exit $code
