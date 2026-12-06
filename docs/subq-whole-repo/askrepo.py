"""Whole-repository Q&A against SubQ Savant with a cache-stable prefix.

usage: askrepo.py <repo> <question>...

Environment:
  SUBQ_API_KEY  required
  EXCLUDE       regex; tracked paths matching it are left out of the snapshot
  SALT          text appended to the snapshot (see ../subq-whole-repo.md, "Fast and slow mode")

Sends to api.subq.ai: all tracked files at HEAD of the repository containing <repo>
that are valid UTF-8 without NUL bytes and at most 2 MB, except the lockfiles in
SKIP. Uncommitted changes are not sent.
"""
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request

API_URL = "https://api.subq.ai/v1/chat/completions"
MODEL = "subq-savant-1.4"
SKIP = {"package-lock.json", "pnpm-lock.yaml", "yarn.lock", "uv.lock"}
MAX_FILE_BYTES = 2_000_000
SYSTEM = (
    "You answer questions about the repository snapshot below. Use only the snapshot. "
    "Cite every claim as path:line. If the snapshot does not contain the answer, say so. Be concise."
)


def git(repo, *args):
    # Drop GIT_DIR and the like, so only <repo> selects the repository.
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    return subprocess.run(["git", "-C", repo, *args], capture_output=True, check=True, env=env).stdout


def included(path):
    """Whether a tracked path (bytes) may be sent."""
    exclude = os.environ.get("EXCLUDE")
    name = path.decode("utf-8", "replace")
    return os.path.basename(name) not in SKIP and not (exclude and re.search(exclude, name))


def snapshot(repo):
    """Return (commit, file count, text): tracked text files at HEAD, sorted, line-numbered."""
    head = git(repo, "rev-parse", "HEAD").decode().strip()
    parts = [f"# Repository snapshot at commit {head}\n"]
    count = 0
    paths = []
    for entry in git(repo, "ls-tree", "-r", "-l", "-z", "--full-tree", head).split(b"\0"):
        if not entry:
            continue
        meta, path = entry.split(b"\t", 1)
        _mode, kind, object_id, size = meta.split()
        # Submodule entries are not blobs; oversized blobs are skipped unread.
        if kind == b"blob" and int(size) <= MAX_FILE_BYTES and included(path):
            paths.append((path, object_id.decode()))
    for path, object_id in sorted(paths):
        blob = git(repo, "cat-file", "blob", object_id)
        if b"\0" in blob:
            continue
        try:
            text = blob.decode("utf-8")
        except UnicodeDecodeError:
            continue
        lines = text.split("\n")  # only LF ends a line, as in editors and grep
        if lines[-1] == "":
            lines.pop()
        body = "".join(f"{number}\t{line}\n" for number, line in enumerate(lines, 1))
        parts.append(f"\n===== FILE {path.decode('utf-8', 'replace')} =====\n{body}")
        count += 1
    return head, count, "".join(parts)


def complete(snap, tail, max_tokens=32000):
    """One stateless request: fixed system prompt, snapshot, then `tail`.

    Returns (seconds, response JSON or None, response headers, error text or None).
    """
    body = {
        "model": MODEL,
        "reasoning_effort": "low",
        "max_tokens": max_tokens,
        "messages": [
            {"role": "system", "content": SYSTEM},
            {"role": "user", "content": snap},
            {"role": "user", "content": tail},
        ],
    }
    request = urllib.request.Request(
        API_URL,
        json.dumps(body).encode(),
        {
            "Authorization": "Bearer " + os.environ["SUBQ_API_KEY"],
            "Content-Type": "application/json",
            "User-Agent": "askrepo-prototype",
        },
    )
    started = time.time()
    try:
        with urllib.request.urlopen(request, timeout=1200) as response:
            result = json.load(response)
            return time.time() - started, result, dict(response.headers), None
    except urllib.error.HTTPError as error:
        text = error.read().decode(errors="replace")[:500]
        return time.time() - started, None, dict(error.headers), f"HTTP {error.code}: {text}"


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    repo = sys.argv[1]
    head, count, snap = snapshot(repo)
    snap += os.environ.get("SALT", "")
    print(f"snapshot {head[:8]}: {count} files, {len(snap):,} chars", flush=True)
    for question in sys.argv[2:]:
        seconds, result, _headers, error = complete(snap, f"# Question\n{question}")
        print(f"\n######## Q: {question}")
        if error:
            print(f"-- {seconds:.1f}s {error}", flush=True)
            continue
        choice = result["choices"][0]
        print(f"-- {seconds:.1f}s usage={json.dumps(result.get('usage'))}")
        print(f"[finish={choice.get('finish_reason')}]\n{choice['message'].get('content')}", flush=True)


if __name__ == "__main__":
    main()
