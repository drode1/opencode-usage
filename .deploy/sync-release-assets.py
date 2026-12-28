#!/usr/bin/env python3
"""Mirror public GitHub release assets into the current Forgejo repository."""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

SEMVER_TAG = re.compile(r"^v[0-9]+\.[0-9]+\.[0-9]+$")
USER_AGENT = "opencode-usage-release-sync"
CHUNK = 1024 * 1024


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, *_args):
        raise urllib.error.HTTPError(
            request.full_url, 310, "unexpected redirect", None, None
        )


def required(name: str) -> str:
    value = os.environ.get(name, "")
    if not value:
        raise RuntimeError(f"missing {name}")
    return value


def request_json(
    url: str,
    *,
    method: str = "GET",
    body: bytes | None = None,
    headers: dict[str, str] | None = None,
    forgejo: bool = False,
):
    request_headers = {"Accept": "application/json", "User-Agent": USER_AGENT}
    if headers:
        request_headers.update(headers)
    opener = (
        urllib.request.build_opener(NoRedirect)
        if forgejo
        else urllib.request.build_opener()
    )
    request = urllib.request.Request(
        url, data=body, headers=request_headers, method=method
    )
    try:
        with opener.open(request, timeout=60) as response:
            payload = response.read()
            return response.status, json.loads(payload) if payload else None
    except urllib.error.HTTPError as error:
        if error.code == 404:
            return 404, None
        detail = error.read(512).decode("utf-8", "replace")
        raise RuntimeError(f"{method} {url}: HTTP {error.code}: {detail}") from error


def forgejo_json(path: str, *, method: str = "GET", payload=None, token: str):
    base = required("FORGEJO_API_BASE").rstrip("/")
    body = None if payload is None else json.dumps(payload).encode()
    status, value = request_json(
        f"{base}{path}",
        method=method,
        body=body,
        headers={
            "Authorization": f"token {token}",
            "Content-Type": "application/json",
        },
        forgejo=True,
    )
    return status, value


def github_json(path: str):
    status, value = request_json(f"https://api.github.com{path}")
    if status == 404:
        raise RuntimeError(f"GitHub API resource was not found: {path}")
    if status != 200:
        raise RuntimeError(f"GitHub API returned HTTP {status}")
    return value


def releases_from_github(repo: str, tag: str | None):
    if tag:
        return [github_json(f"/repos/{repo}/releases/tags/{urllib.parse.quote(tag)}")]
    releases = []
    for page in range(1, 100):
        batch = github_json(f"/repos/{repo}/releases?per_page=100&page={page}")
        releases.extend(batch)
        if len(batch) < 100:
            return releases
    raise RuntimeError("GitHub release pagination exceeded safety bound")


def download(url: str, destination: Path, *, expected: str | None = None):
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    digest = hashlib.sha256()
    with (
        urllib.request.urlopen(request, timeout=120) as response,
        destination.open("wb") as output,
    ):
        while chunk := response.read(CHUNK):
            digest.update(chunk)
            output.write(chunk)
    actual = digest.hexdigest()
    if expected and expected.removeprefix("sha256:").lower() != actual:
        raise RuntimeError(f"SHA-256 mismatch for {destination.name}")
    return actual


def upload_asset(base: str, repo: str, release_id: int, path: Path, token: str):
    boundary = b"----opencode-usage-release-sync"
    content = path.read_bytes()
    header = (
        b"--"
        + boundary
        + b"\r\n"
        + f'Content-Disposition: form-data; name="file"; filename="{path.name}"\r\n'.encode()
        + b"Content-Type: application/octet-stream\r\n\r\n"
    )
    body = header + content + b"\r\n--" + boundary + b"--\r\n"
    request_json(
        f"{base.rstrip('/')}/repos/{repo}/releases/{release_id}/assets?name="
        + urllib.parse.quote(path.name, safe=""),
        method="POST",
        body=body,
        headers={
            "Authorization": f"token {token}",
            "Content-Type": f"multipart/form-data; boundary={boundary.decode()}",
        },
        forgejo=True,
    )


def sync_release(github_release: dict, *, repo: str, base: str, token: str):
    tag = github_release.get("tag_name", "")
    if not SEMVER_TAG.fullmatch(tag):
        return
    if github_release.get("draft") or github_release.get("prerelease"):
        return

    status, forgejo_release = forgejo_json(
        f"/repos/{repo}/releases/tags/{urllib.parse.quote(tag)}", token=token
    )
    if status == 404:
        status, forgejo_release = forgejo_json(
            f"/repos/{repo}/releases",
            method="POST",
            payload={
                "tag_name": tag,
                "target_commitish": tag,
                "name": github_release.get("name") or tag,
                "body": github_release.get("body") or "",
                "draft": False,
                "prerelease": False,
            },
            token=token,
        )
    if status not in (200, 201) or not forgejo_release:
        raise RuntimeError(f"cannot obtain Forgejo release {tag}")
    release_id = forgejo_release["id"]

    _, existing = forgejo_json(
        f"/repos/{repo}/releases/{release_id}/assets", token=token
    )
    existing_by_name = {asset["name"]: asset for asset in existing or []}
    with tempfile.TemporaryDirectory(prefix="usage-release-") as temporary:
        for asset in github_release.get("assets", []):
            name = asset.get("name", "")
            expected = asset.get("digest")
            if not name or not expected:
                raise RuntimeError(
                    f"GitHub asset {name or '<unnamed>'} has no SHA-256 digest"
                )
            if Path(name).name != name or name in {".", ".."}:
                raise RuntimeError(
                    f"GitHub asset name is not a plain filename: {name!r}"
                )
            path = Path(temporary) / name
            download(asset["browser_download_url"], path, expected=expected)
            old = existing_by_name.get(name)
            if old:
                old_path = Path(temporary) / f"existing-{name}"
                old_url = old.get("browser_download_url")
                if not old_url:
                    raise RuntimeError(f"Forgejo asset {name} has no download URL")
                download(old_url, old_path, expected=expected)
                continue
            upload_asset(base, repo, release_id, path, token)


def main():
    if os.environ.get("GITHUB_SERVER_URL") != "https://github.com":
        raise RuntimeError("release sync is only enabled from GitHub Actions")
    if os.environ.get("GITHUB_REPOSITORY") != "drode1/opencode-usage":
        raise RuntimeError("release sync is restricted to drode1/opencode-usage")
    repo = required("FORGEJO_REPOSITORY")
    github_repo = required("GITHUB_REPOSITORY_SOURCE")
    token = required("FORGEJO_TOKEN")
    tag = os.environ.get("SYNC_TAG") or None
    releases = releases_from_github(github_repo, tag)
    if tag and not releases:
        raise RuntimeError(f"GitHub release {tag} was not found")
    for release in releases:
        sync_release(
            release,
            repo=repo,
            base=required("FORGEJO_API_BASE"),
            token=token,
        )


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(f"release sync failed: {error}", file=sys.stderr)
        sys.exit(1)
