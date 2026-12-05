#!/usr/bin/env bash
set -euo pipefail

base_sha=${1:?Pass the pull request base or previous main tip.}
head_sha=${2:-HEAD}
git cat-file -e "$head_sha^{commit}"
git cat-file -e "$base_sha^{commit}"
if [[ $(git rev-parse --is-shallow-repository) == true ]]; then
  echo "Gitleaks requires a full Git checkout." >&2
  exit 1
fi
if [[ ${GITHUB_EVENT_NAME:-} == push ]] && ! git merge-base --is-ancestor "$base_sha" "$head_sha"; then
  echo "Gitleaks requires the previous main tip to be an ancestor of the pushed commit." >&2
  exit 1
fi

scratch=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/gda-gitleaks.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT

# Use the event base's policy and scan without checking out files. Gitleaks
# also reads a .gitleaksignore in the scan root, even with an explicit one.
config="$scratch/gitleaks.toml"
ignore="$scratch/.gitleaksignore"
if git cat-file -e "$base_sha:.gitleaks.toml" 2>/dev/null; then
  git show "$base_sha:.gitleaks.toml" > "$config"
else
  printf '[extend]\nuseDefault = true\n' > "$config"
fi
if git cat-file -e "$base_sha:.gitleaksignore" 2>/dev/null; then
  git show "$base_sha:.gitleaksignore" > "$ignore"
else
  touch "$ignore"
fi

scan_history() (
  cd "$1"
  "${GITLEAKS_BIN:-gitleaks}" git . --redact=100 --verbose --exit-code 1 \
    --log-opts='--text --diff-merges=first-parent HEAD' --ignore-gitleaks-allow \
    --config "$config" --gitleaks-ignore-path "$ignore"
)

git clone --quiet --shared --bare . "$scratch/history.git"
git -C "$scratch/history.git" update-ref --no-deref HEAD "$(git rev-parse "$head_sha")"
scan_history "$scratch/history.git"

# Exercise the same scan and policy on a throwaway commit. Generate the
# synthetic value at runtime so it never enters the repository or job log.
probe="$scratch/probe"
git init --quiet "$probe"
printf 'STRIPE_SECRET_KEY="sk_test_%s"\n' "$(openssl rand -hex 18)" > "$probe/planted.txt"
git -C "$probe" add planted.txt
git -C "$probe" -c user.name='Gitleaks self-test' -c user.email=gitleaks@example.invalid \
  -c core.hooksPath=/dev/null -c commit.gpgsign=false commit --quiet -m 'Plant synthetic secret'
if probe_output=$(scan_history "$probe" 2>&1) || [[ $probe_output != *'leaks found: 1'* ]]; then
  echo "Gitleaks self-test failed to detect the synthetic secret." >&2
  exit 1
fi
echo "Gitleaks detected the synthetic secret in the temporary commit."
