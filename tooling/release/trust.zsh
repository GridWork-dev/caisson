#!/bin/zsh
emulate -LR zsh
setopt pipefail
umask 077

# For the owner of the packages on npm, on their own computer. It reads the list of the next release
# (release.json on main) and does the next step for each package on it:
#
#   its new version is not out yet       tells npm that the release workflow may publish it
#   its new version came from there      tells npm to take it from no token any more
#   npm does not know the package        nothing
#
#   zsh trust.zsh
#
# Run it on the day of the release: npm lets a setup expire if no release works within two days. npm stores
# the name of the repository, so this works only when the public repository has its final name,
# GridWork-dev/caisson. It stops before it asks npm anything if that is not so yet.
#
# It shows what it will do, and asks. It never changes or deletes a setup that is there, and it can be
# started again at any time. The npm on this computer stays as it is.
repo=GridWork-dev/caisson
repo_id=1516272663
workflow=release.yml
environment=npm
npm_version=11.21.3 # of 18 November 2026
registry=https://registry.npmjs.org
github=https://api.github.com

stop() {
  print -ru2 -- "$1"
  print -ru2 -- 'You can start this again at any time. It repeats nothing that is done.'
  exit 1
}

for program in curl mktemp node npx sed; do
  command -v $program >/dev/null || stop "Missing: $program. Install the LTS version of Node.js from https://nodejs.org and open a new Terminal window."
done
node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 9) ? 0 : 1)' ||
  stop 'This needs Node.js 22.9 or newer: install the LTS version from https://nodejs.org.'
tmp=$(mktemp -d "${${TMPDIR:-/tmp}%/}/trust.XXXXXXXX") || exit 1
trap 'rm -rf -- "$tmp"' EXIT
trap 'exit 130' INT
cd -- "$tmp" || exit 1 # so that npm reads no settings of a project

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
  answer=$(run_npm "$@" --json 2>"$tmp/errors") && return 0
  [[ "$(<"$tmp/errors")" == *'code EOTP'* ]] || return 1
  print -r -- '
npm asks for your passkey. Press Enter and confirm in the browser.
IMPORTANT: choose there to skip the question for the next 5 minutes. Otherwise npm asks for every package.
'
  on_screen=1
  run_npm "$@" 2>"$tmp/errors"
}

# Read npm's answer into $state: right, none, or the other setups in words.
read_answer() {
  state=$(print -r -- "$answer" | node -e '
    const [repository, file, environment] = process.argv.slice(1);
    const text = require("node:fs").readFileSync(0, "utf8");
    // npm prints one JSON object after the other.
    const setups = text.split(/^(?=\{)/m).filter((part) => part.trim() !== "").map((part) => JSON.parse(part));
    const right = (s) => s.type === "github" && s.repository === repository && s.file === file &&
      s.environment === environment && s.permissions?.includes("createPackage");
    const words = (s) => [s.type, s.repository, s.file, s.environment].filter(Boolean).join(" ");
    console.log(setups.some(right) ? "right" : setups.map(words).join(", ") || "none");
  ' "$repo" "$workflow" "$environment") || stop "npm's answer for $1 could not be read."
}

# Which setup does npm have for a package?
look() {
  ask_npm trust list "$1" || { show_errors; stop "npm did not say what is set up for $1."; }
  if (( on_screen )); then
    answer=$(run_npm trust list "$1" --json 2>"$tmp/errors") || {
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

# 1. Is GitHub ready? Otherwise the first release cannot work, and the setup would expire.
read_github '' | node -e '
  const repo = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  process.exit(repo.id === Number(process.argv[1]) && !repo.archived && !repo.private ? 0 : 1);
' "$repo_id" || stop "$repo on GitHub is archived, not public or still the repository that had this name before. Wait until the move is finished."
read_github "/environments/$environment/deployment-branch-policies" | node -e '
  const { branch_policies: rules } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  process.exit(rules.length === 1 && rules[0].name === "main" ? 0 : 1);
' || stop "The environment $environment on GitHub is missing, or it is not limited to the branch main. That has to change first."
read_github "/contents/.github/workflows/$workflow?ref=main" >/dev/null

# 2. What is public on npm? One line for each package of the list: name, version, what comes next.
rows=(${(f)"$(read_github '/contents/tooling/release/release.json?ref=main' | node -e '
  const [registry] = process.argv.slice(1);
  const list = Object.entries(JSON.parse(require("node:fs").readFileSync(0, "utf8")));
  const ask = async (page) => {
    const answer = await fetch(`${registry}/${page}`, { signal: AbortSignal.timeout(20000) });
    if (answer.status === 404) return undefined;
    if (!answer.ok) throw new Error(`npm answered ${answer.status}`);
    return answer.json();
  };
  const next = async (id, version) => {
    if (!(await ask(`-/package/${id}/dist-tags`))) return "unknown";
    const out = await ask(`${id}/${version}`);
    if (!out) return "trust";
    return out._npmUser?.trustedPublisher?.id === "github" ? "close" : "by-hand";
  };
  (async () => {
    if (!list.length) throw new Error("the list is empty");
    for (const [name, { version }] of list) {
      if (!/^@caisson-sh\/[a-z0-9-]+$/.test(name) || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error("wrong entry");
      console.log(name, version, await next(name.replace("/", "%2f"), version));
    }
  })().catch((error) => { console.error(error.message); process.exit(1); });
' "$registry")"}) && (( ${#rows} )) || stop 'The list of the next release, or what npm has of it, could not be read.'

typeset -a trust close
for row in $rows; do
  parts=(${=row})
  case ${parts[3]} in
    trust) trust+=(${parts[1]}); print -r -- "  ${parts[1]} ${parts[2]}: may be published by the release workflow" ;;
    close) close+=(${parts[1]}); print -r -- "  ${parts[1]}: from no token any more. ${parts[2]} came from the workflow" ;;
    by-hand) print -r -- "  ${parts[1]}: nothing. ${parts[2]} is out already" ;;
    *) print -r -- "  ${parts[1]}: nothing. npm does not know this package" ;;
  esac
done
(( ${#trust} + ${#close} )) || { print -r -- 'There is nothing to do.'; exit 0; }

# 3. Ask, sign in, and do it.
print -r -- "
The workflow is $workflow in github.com/$repo, and only in its protected environment \"$environment\".
Nothing is published now."
print -n -- 'Type yes to tell npm that: '
IFS= read -r reply
[[ "$reply" == yes ]] || stop 'Nothing was changed.'
if ! run_npm whoami >/dev/null 2>&1; then
  print -r -- 'First sign in to npm with the account that owns the packages. A browser page opens.'
  run_npm login || stop 'Not signed in.'
fi

typeset -a failed
done_with() {
  if [[ $2 == right ]]; then print -r -- "  $1: $3"; else print -r -- "  $1: MISSING"; failed+=($1); fi
}
for name in $trust; do
  look $name
  [[ $state == (right|none) ]] || print -r -- "  $name: another setup is there and stays: $state"
  if [[ $state != right ]]; then
    if ask_npm trust github $name --file $workflow --repo $repo --env $environment --allow-publish --yes; then
      if (( on_screen )); then look $name; else read_answer $name; fi
    else
      show_errors
      state=failed
    fi
  fi
  done_with $name $state 'may be published by the release workflow'
done
for name in $close; do
  # npm's website calls this "Require two-factor authentication and disallow tokens".
  if ask_npm access set mfa=publish $name; then state=right; else show_errors; state=failed; fi
  done_with $name $state 'from no token any more'
done

# 4. The result.
print -r -- "
Done: $(( ${#trust} + ${#close} - ${#failed} )) of $(( ${#trust} + ${#close} ))."
(( ! ${#failed} )) || stop "Missing: ${(j:, :)failed}."
(( ${#trust} )) || exit 0
print -r -- "The release has to work before $(node -p 'new Date(Date.now() + 47 * 3600e3).toLocaleString("en-GB", { dateStyle: "full", timeStyle: "short" })').
A setup that npm let expire still looks right here. If the release says that npm does not accept it, delete the
setup at https://www.npmjs.com/package/<name>/access and start this again."
