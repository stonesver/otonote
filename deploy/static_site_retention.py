"""Collect private static delivery metadata and review it offline. No mutation mode."""
import argparse
from collections import defaultdict
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path

from tools import static_site as site
from tools.materialize_r2_content import R2Reader, parse_pointer
from tools.operations import PAIR, SHA256

PREFIX = site.STATE + "/"
LIVE = PREFIX + "live.json"
ORIGIN = PREFIX + "origin.json"
WINDOW = timedelta(days=30)


def collect(store):
    """One paginated LIST bracketed by two small reads of the activation record."""
    start = datetime.now(timezone.utc)
    live = site.read_live(store)
    pages = store.client.get_paginator("list_objects_v2").paginate(
        Bucket=store.bucket, Prefix=PREFIX
    )
    objects = [
        {"key": row["Key"], "bytes": row["Size"], "lastModified": row["LastModified"].isoformat()}
        for page in pages for row in page.get("Contents", [])
    ]
    inventory = {"asOf": start.isoformat(), "live": live, "objects": objects}
    if any(row["key"] == ORIGIN for row in objects):
        inventory["origin"] = json.loads(store.control(ORIGIN) or b"null")
    if site.read_live(store) != live:
        raise ValueError("live.json changed during inventory")
    return inventory


def timestamp(value):
    instant = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if instant.tzinfo is None:
        raise ValueError("inventory timestamps must include a UTC offset")
    return instant


def dependencies(pairs, codes):
    # Worker bindings identify both renders but do not identify the code receipt.
    if not isinstance(pairs, dict) or set(pairs) != set(site.REGIONS):
        raise ValueError("missing regional pair")
    if not all(isinstance(p, str) and PAIR.fullmatch(p) for p in pairs.values()):
        raise ValueError("invalid pair")
    global_pair, jp_pair = (pairs[r] for r in site.REGIONS)
    if global_pair == jp_pair or global_pair[:24] != jp_pair[:24]:
        raise ValueError("inconsistent regional pairs")
    archives = codes.get(global_pair[:24], set())
    keys = {site.retained_key(pairs), *(f"{PREFIX}renders/{p}.tar.gz" for p in pairs.values())}
    return keys | archives, len(archives)


def evaluate(inventory, references):
    """Only a positively identified retired release can contribute candidates."""
    cutoff = timestamp(inventory["asOf"]) - WINDOW
    objects = {}
    codes = defaultdict(set)
    renders = {}
    keep = defaultdict(set)
    retired = set()
    retired_groups = []
    gaps = []
    for row in inventory["objects"]:
        key = row["key"]
        if not key.startswith(PREFIX):
            continue
        if key in objects:
            raise ValueError("duplicate inventory key")
        objects[key] = row
        parts = key.removeprefix(PREFIX).split("/")
        if len(parts) == 3 and parts[0] == "code" and parts[2].endswith(".tar.gz"):
            if SHA256.fullmatch(parts[2].removesuffix(".tar.gz")):
                codes[parts[1]].add(key)
        elif parts[0] == "renders":
            renders[key] = parts[-1].split("-")[0]
        elif key.endswith(".json") and key not in (LIVE, ORIGIN):
            gaps.append(f"unknown control: {key}")
        if timestamp(row["lastModified"]) >= cutoff:
            keep[key].add("within-window")
    keep[LIVE].add("control")

    def group(role, pairs):
        try:
            keys, receipts = dependencies(pairs, codes)
        except ValueError as error:
            gaps.append(f"{role}: {error}")
            return
        if not receipts or not keys <= objects.keys():
            gaps.append(f"{role}: incomplete archives for {pairs}")
        if role == "retired":
            if receipts == 1:
                retired.update(keys)
                retired_groups.append(keys)
        else:
            for key in keys:
                keep[key].add(role)

    live = inventory.get("live")
    live_pairs = live.get("pairs") if isinstance(live, dict) else None
    group("live", live_pairs)
    try:
        code = site.validate_code_identity(live["inputs"]["code"])
        for region in site.REGIONS:
            parse_pointer(json.dumps(live["inputs"]["pointers"][region]).encode(), region)
        if LIVE not in objects or site.archive_key(code) not in objects:
            gaps.append("missing live record or exact code receipt")
        if not all(p.startswith(code["codeId"] + "-") for p in live_pairs.values()):
            gaps.append("live code and pairs disagree")
    except (KeyError, ValueError, TypeError, AttributeError):
        gaps.append("missing or invalid live record")

    if ORIGIN in objects or "origin" in inventory:
        keep[ORIGIN].add("control")
        group("origin", inventory.get("origin"))
    if references.get("asOf") != inventory["asOf"]:
        gaps.append("references do not match inventory time")
    for role in ("active", "previous"):
        group(role, references.get(role))
    if references.get("active") != live_pairs:
        gaps.append("active Worker not confirmed against live record")
    for role in ("rollback", "inFlight", "compatibility", "retired", "recentReads", "pins", "unresolved"):
        values = references.get(role)
        if not isinstance(values, list):
            gaps.append(f"{role}: not checked")
        elif role == "unresolved":
            gaps.extend(values)
        elif role in ("recentReads", "pins"):
            for key in values:
                if key not in objects:
                    gaps.append(f"{role}: unknown key {key}")
                keep[key].add(role)
        else:
            for pairs in values:
                group(role, pairs)

    # Keep the complete release on evidence of use, even when only the
    # compatibility archive was fetched. Shared code may also serve other pairs.
    protected = set(keep)
    for keys in retired_groups:
        if keys & protected:
            for key in keys:
                keep[key].add("protected-release")
    for render, code_id in renders.items():
        if render not in retired or render in keep:
            for key in codes[code_id] & retired:
                keep[key].add("render-dependency")

    summary = {name: {"count": 0, "bytes": 0} for name in ("keep", "review", "candidate")}
    results = []
    for key, row in sorted(objects.items()):
        if key in keep:
            status, reasons = "keep", sorted(keep[key])
        elif gaps:
            status, reasons = "review", ["unresolved-references"]
        elif key not in retired:
            status, reasons = "review", ["no-unambiguous-retired-release"]
        else:
            status, reasons = "candidate", ["retired-outside-window"]
        summary[status]["count"] += 1
        summary[status]["bytes"] += row["bytes"]
        results.append({**row, "status": status, "reasons": reasons})
    return {"asOf": inventory["asOf"], "cutoff": cutoff.isoformat(),
            "gaps": gaps, "summary": summary, "objects": results}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("collect", help="read private R2 metadata")
    review = commands.add_parser("review", help="evaluate saved JSON without network access")
    review.add_argument("inventory", type=Path)
    review.add_argument("--references", type=Path)
    args = parser.parse_args()
    if args.command == "collect":
        result = collect(site.state_reader(R2Reader.from_environment()))
    else:
        refs = json.loads(args.references.read_bytes()) if args.references else {}
        result = evaluate(json.loads(args.inventory.read_bytes()), refs)
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
