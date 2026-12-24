"""Daily map update: merge recently changed PlanIt applications into the map file.

Run once a day by .github/workflows/update-map-data.yml. Needs no database: the
previous output file is the starting point, and only records changed since it was
written are requested, so a normal day is two or three requests.

    python scripts/update_map_data.py --previous old.geojson --output new.geojson

If anything goes wrong it exits with an error and writes nothing, so the map
keeps showing the last good data.
"""
from __future__ import annotations

import argparse
import json
import logging
import sys
from collections.abc import Iterable
from datetime import date, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from planning_dashboard import config  # noqa: E402
from planning_dashboard.planit import (  # noqa: E402
    PlanItClient,
    PlanItError,
    normalize_record,
    utc_now_iso,
)

log = logging.getLogger("update_map_data")

COUNTY = "Gloucestershire"  # PlanIt's county area; its districts are included
# PlanIt rejects responses over 1 MB; these fields average about 0.7 KB a record.
FIELDS = (
    "uid,area_name,address,postcode,description,start_date,"
    "decided_date,app_state,url,link,location_x,location_y"
)
PAGE_SIZE = 750
PAGE_DELAY = 60.0  # seconds between pages; PlanIt rate-limits heavy use
# PlanIt "changes" tens of thousands of old records in bulk. Only applications
# received in the last year (the map's longest set period) are kept up to date.
RECEIVED_WITHIN_DAYS = 366
OVERLAP_DAYS = 2  # re-request a little of the previous period so nothing slips by

AUTHORITY_NAMES = {a.planit_name: a.name for a in config.AUTHORITIES}


def changed_since(previous: dict) -> str:
    """Date from which to request changes, based on the previous file."""
    last = previous.get("fetched_at") or max(
        f["properties"].get("received_date") or "" for f in previous["features"]
    )
    return (date.fromisoformat(last[:10]) - timedelta(days=OVERLAP_DAYS)).isoformat()


def merge(previous: dict, records: Iterable[dict], fetched_at: str) -> dict:
    """Return a new FeatureCollection with ``records`` merged over ``previous``."""
    features = {
        (f["properties"]["authority"], f["properties"]["ref"]): f
        for f in previous["features"]
    }
    for rec in records:
        row = normalize_record(rec)
        authority = AUTHORITY_NAMES.get(row["planit_name"])
        if not authority or not row["application_ref"]:
            continue
        key = (authority, row["application_ref"])
        if row["latitude"] is not None:
            geometry = {"type": "Point", "coordinates": [row["longitude"], row["latitude"]]}
        elif key in features:
            geometry = features[key]["geometry"]  # keep the location we had
        else:
            continue  # nothing to plot
        features[key] = {
            "type": "Feature",
            "geometry": geometry,
            "properties": {
                "authority": authority,
                "ref": row["application_ref"],
                "description": row["description"],
                "address": row["address"],
                "received_date": row["received_date"],
                "decision_date": row["decision_date"],
                "status": row["status"],
                "official_url": row["official_url"],
                "planit_url": row["planit_url"],
            },
        }
    ordered = sorted(
        features.values(),
        key=lambda f: f["properties"].get("received_date") or "",
        reverse=True,
    )
    return {"type": "FeatureCollection", "fetched_at": fetched_at, "features": ordered}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--previous", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

    previous = json.loads(args.previous.read_text(encoding="utf-8"))
    since = changed_since(previous)
    fetched_at = utc_now_iso()  # before fetching, so later changes are caught next time
    received = (date.today() - timedelta(days=RECEIVED_WITHIN_DAYS)).isoformat()
    log.info("Requesting applications changed since %s, received since %s", since, received)

    client = PlanItClient(delay=PAGE_DELAY)
    records = list(
        client.fetch_applications(
            COUNTY,
            changed_start=since,
            received_start=received,
            include_sub_areas=True,
            page_size=PAGE_SIZE,
            fields=FIELDS,
        )
    )
    result = merge(previous, records, fetched_at)

    args.output.write_text(json.dumps(result, separators=(",", ":")), encoding="utf-8")
    log.info(
        "%d changed records; map now has %d applications (was %d)",
        len(records), len(result["features"]), len(previous["features"]),
    )
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except PlanItError as exc:
        print(f"::error::{exc}")  # shown on the GitHub Actions run page
        raise SystemExit(1) from exc
