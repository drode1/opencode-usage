#!/usr/bin/env bash
set -euo pipefail

ROOT=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
CONFIG="$ROOT/.version-bump.json"
MANIFEST="$ROOT/.deploy/version-manifest.py"

: "${GITHUB_SHA:?GITHUB_SHA is required}"
: "${GITHUB_REF_NAME:?GITHUB_REF_NAME is required}"
: "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"
: "${GITHUB_SERVER_URL:?GITHUB_SERVER_URL is required}"
: "${GITHUB_TOKEN:?GITHUB_TOKEN is required}"

log() { printf '%s\n' "$*" >&2; }
die() { log "Ошибка: $*"; exit 1; }

cd "$ROOT"
[[ $(git rev-parse HEAD) == "$GITHUB_SHA" ]] || die 'HEAD не совпадает с проверенным коммитом'
git config user.name 'forgejo-actions[bot]'
git config user.email 'forgejo-actions[bot]@users.noreply.local'

current_version=$(python3 "$MANIFEST" version "$ROOT" "$CONFIG")
next_patch() { python3 "$MANIFEST" next-patch "$ROOT" "$CONFIG"; }

tag_commit() {
  local tag=$1
  git ls-remote --tags origin "refs/tags/$tag" "refs/tags/$tag^{}" |
    awk -v plain="refs/tags/$tag" -v peeled="refs/tags/$tag^{}" \
      '$2 == peeled {commit=$1} $2 == plain {raw=$1} END {if (commit != "") print commit; else print raw}'
}

api_base="${GITHUB_SERVER_URL%/}/api/v1/repos/${GITHUB_REPOSITORY}"
bump_details() {
  local version=$1 previous=$2
  python3 - "$previous" "$version" <<'PY'
import sys

def parse(value):
    try:
        return tuple(int(part) for part in value.removeprefix("v").split("."))
    except ValueError:
        return None

previous = parse(sys.argv[1])
current = parse(sys.argv[2])
if current is None or previous is None or len(current) != 3 or len(previous) != 3:
    previous = current = (0, 0, 0)
if current[0] != previous[0]:
    kind, reason = "MAJOR", "Ломающие изменения или несовместимая миграция."
elif current[1] != previous[1]:
    kind, reason = "MINOR", "Обратно совместимые возможности и добавления."
else:
    kind, reason = "PATCH", "Обратно совместимые исправления и внутренние изменения."
print(kind)
print(reason)
PY
}
create_release() {
  local tag=$1
  local payload body code kind reason previous_tag
  previous_tag=$(git tag --list 'v[0-9]*.[0-9]*.[0-9]*' --sort=-version:refname | grep -vx "$tag" | head -n 1 || true)
  { read -r kind; read -r reason; } < <(bump_details "${tag#v}" "${previous_tag:-}")
  payload=$(TAG="$tag" REF="$GITHUB_REF_NAME" KIND="$kind" REASON="$reason" python3 -c \
    'import json, os; tag=os.environ["TAG"]; ref=os.environ["REF"]; kind=os.environ["KIND"]; reason=os.environ["REASON"]; body=f"Автоматический релиз из {ref}.\n\nПовышение: {kind}.\nПричина: {reason}"; print(json.dumps({"tag_name":tag,"target_commitish":ref,"name":"Релиз "+tag,"body":body}, ensure_ascii=False))')
  body=$(mktemp)
  code=$(curl -sS -o "$body" -w '%{http_code}' \
    --request POST \
    --header "Authorization: token ${GITHUB_TOKEN}" \
    --header 'Content-Type: application/json' \
    --data "$payload" \
    "${api_base}/releases") || { rm -f -- "$body"; return 1; }

  case "$code" in
    201)
      log "Создан Forgejo Release ${tag}"
      ;;
    409)
      if ! curl -fsS --header "Authorization: token ${GITHUB_TOKEN}" \
        "${api_base}/releases/tags/${tag}" |
        python3 -c 'import json, sys; release=json.load(sys.stdin); sys.exit(release.get("tag_name") != sys.argv[1] or release.get("draft") is not False)' "$tag"; then
        cat "$body" >&2 || true
        rm -f -- "$body"
        die "конфликт, но опубликованный релиз ${tag} не найден"
      fi
      log "Forgejo Release ${tag} уже существует"
      ;;
    *)
      log "Не удалось создать Forgejo Release ${tag}: HTTP ${code}"
      cat "$body" >&2 || true
      rm -f -- "$body"
      return 1
      ;;
  esac
  rm -f -- "$body"
}

publish_tag() {
  local version=$1
  local ref=$2
  local tag="v${version}"
  local existing
  existing=$(tag_commit "$tag")
  if [[ -n $existing ]]; then
    [[ $existing == "$ref" ]] || die "тег ${tag} уже указывает на другой коммит"
  else
    git tag -a "$tag" "$ref" -m "Релиз ${tag}"
    git push origin "refs/tags/${tag}"
  fi
  create_release "$tag"
}

# Повторный запуск упавшего release-job может увидеть уже отправленный bump-коммит.
remote_main=$(git ls-remote --exit-code origin refs/heads/main | cut -f1)
if [[ $remote_main != "$GITHUB_SHA" ]]; then
  git fetch --no-tags origin refs/heads/main
  remote_main=$(git rev-parse FETCH_HEAD)
  read -r commit parent extra < <(git rev-list --parents -n 1 "$remote_main")
  subject=$(git show -s --format=%s "$remote_main")
  candidate_version=$(git show "${remote_main}:.version-bump.json" | python3 -c 'import json, sys; print(json.load(sys.stdin)["version"])')
  expected_next=$(next_patch)
  if [[ $commit == "$remote_main" && $parent == "$GITHUB_SHA" && -z ${extra:-} &&
        "$subject" == "Подготовил выпуск v${candidate_version}" &&
        ( $candidate_version == "$current_version" || $candidate_version == "$expected_next" ) ]]; then
    publish_tag "$candidate_version" "$remote_main"
    exit 0
  fi
  log 'В main появился другой коммит; пропускаю устаревший выпуск'
  exit 0
fi

current_tag_ref=$(tag_commit "v${current_version}")
if [[ $current_tag_ref == "$GITHUB_SHA" ]]; then
  publish_tag "$current_version" "$GITHUB_SHA"
  exit 0
fi

version=$current_version
if [[ -n $current_tag_ref ]]; then
  version=$(next_patch)
  next_tag_ref=$(tag_commit "v${version}")
  [[ -z $next_tag_ref ]] || die "тег v${version} уже занят"
  "$ROOT/.deploy/bump-version.sh" "$version"
fi

npm run bundle --if-present
mapfile -d '' -t stage_paths < <(python3 "$MANIFEST" paths "$ROOT" "$CONFIG")
for path in "${stage_paths[@]}"; do
  [[ -e $path ]] || die "не найден файл выпуска: ${path}"
  git add -f -- "$path"
done

release_ref=$GITHUB_SHA
if ! git diff --cached --quiet; then
  # Без [skip ci]: иначе GitHub пропустит и публикацию релиза по зеркальному тегу.
  git commit -m "Подготовил выпуск v${version}"
  release_ref=$(git rev-parse HEAD)
  git push origin "${release_ref}:refs/heads/main"
fi

publish_tag "$version" "$release_ref"
