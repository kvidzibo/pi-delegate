"""Probe SubQ Savant latency and cache hits for one repository snapshot.

usage: cachetest.py <repo> <calls> [gap_seconds]

Sends <calls> sequential requests that share the snapshot and differ only in a
trivial final question, and prints latency, cached tokens and the relay that served
each one.

Environment (besides those of askrepo.py):
  SNAP_CHARS  truncate the snapshot to this many characters, before PRE and SALT are added
  PRE         text put before the snapshot
  MAXTOK      max_tokens (default 4000)

Example, trying five salts on the full snapshot:
  for i in 0 1 2 3 4; do SALT=$'\\n'"# salt $i" python3 -I cachetest.py ~/repo 3; done
"""
import os
import sys
import time

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import askrepo  # noqa: E402


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    repo, calls = sys.argv[1], int(sys.argv[2])
    gap = float(sys.argv[3]) if len(sys.argv) > 3 else 0
    _head, _count, snap = askrepo.snapshot(repo)
    if os.environ.get("SNAP_CHARS"):
        snap = snap[: int(os.environ["SNAP_CHARS"])]
    snap = os.environ.get("PRE", "") + snap + os.environ.get("SALT", "")
    max_tokens = int(os.environ.get("MAXTOK", "4000"))
    run = int(time.time()) % 100000
    start = time.time()
    for index in range(calls):
        began = time.time() - start
        seconds, result, headers, error = askrepo.complete(
            snap, f"# Question\nReply with the single token r{run}_{index}.", max_tokens
        )
        if error:
            outcome = error[:200]
        else:
            usage = result["usage"]
            outcome = f"cached={usage['prompt_tokens_details']['cached_tokens']:>7} prompt={usage['prompt_tokens']}"
        lowered = {key.lower(): value for key, value in headers.items()}
        zone = lowered.get("x-subq-relay-availability-zone", "?")
        task = lowered.get("x-subq-relay-task-id", "?")[:4]
        print(f"[{index}] start=+{began:6.1f}s took={seconds:5.1f}s {outcome} az={zone} task={task}", flush=True)
        if index < calls - 1:
            time.sleep(gap)


if __name__ == "__main__":
    main()
