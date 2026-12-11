"""Seed the public first-publication ledger for media that is already public.

Run once per region before long media caching is enabled. Existing ledger
entries are never moved later. Media that is present in both the current and
the previous public snapshot can use an explicitly verified stable timestamp.
Media unique to the current snapshot starts its window when seeded.
"""
from __future__ import annotations

import argparse
import json
import time

from tools.r2_content import S3Bucket, pointer_key
from tools.materialize_r2_content import parse_pointer
from tools.r2_shared_media import REGIONS, load_first_seen, merge_first_seen, snapshot_media_shas

PREVIOUS_KEYS = {"global": "content/previous.json", "jp": "content/jp/previous.json"}


def snapshot_shas(bucket, region, key):
    item = bucket.get(key)
    if item is None:
        return set()
    pointer, _ = parse_pointer(item[0], region)
    return snapshot_media_shas(bucket, pointer, region)


def plan(bucket, region, *, stable_timestamp=None, now=None):
    now = int(time.time()) if now is None else now
    if stable_timestamp is not None and (type(stable_timestamp) is not int or not 0 < stable_timestamp <= now):
        raise ValueError("stable timestamp must be a past epoch second")
    current = snapshot_shas(bucket, region, pointer_key(region))
    previous = snapshot_shas(bucket, region, PREVIOUS_KEYS[region])
    baseline = current & previous
    recent = current - previous
    recorded = load_first_seen(bucket, region)
    return {"region": region, "now": now, "stableTimestamp": stable_timestamp,
            "currentMedia": len(current), "baselineMedia": len(baseline),
            "recentMedia": len(recent), "alreadyRecorded": len(current & set(recorded)),
            "baseline": sorted(baseline), "recent": sorted(recent)}


def apply(bucket, region, *, stable_timestamp=None, now=None):
    report = plan(bucket, region, stable_timestamp=stable_timestamp, now=now)
    if report["baseline"]:
        merge_first_seen(bucket, region, report["baseline"], report["now"],
                         first_published_at=report["stableTimestamp"])
    if report["recent"]:
        merge_first_seen(bucket, region, report["recent"], report["now"])
    return {key: value for key, value in report.items() if key not in ("baseline", "recent")}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--region", choices=REGIONS, required=True)
    parser.add_argument("--stable-timestamp", type=int,
                        help="epoch seconds for media present in both the current and previous public snapshot")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="report without writing (default)")
    mode.add_argument("--apply", action="store_true", help="write the ledger")
    args = parser.parse_args(argv)
    try:
        bucket = S3Bucket.from_environment(8)
        report = (apply if args.apply else plan)(bucket, args.region, stable_timestamp=args.stable_timestamp)
        print(json.dumps({**{key: value for key, value in report.items() if key not in ("baseline", "recent")},
                          "applied": args.apply, "status": "seeded" if args.apply else "planned"}))
    except Exception as error:
        # Keep transport credentials and private endpoint details out of workflow output.
        print(json.dumps({"status": "failed", "errorType": type(error).__name__}))
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
