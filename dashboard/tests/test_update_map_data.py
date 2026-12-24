"""Tests for the daily map update (no network)."""
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT), str(ROOT / "scripts")]

import update_map_data as job  # noqa: E402
from planning_dashboard.planit import PlanItClient, PlanItError  # noqa: E402


def record(uid="26/1/FUL", **over):
    rec = {
        "uid": uid, "area_name": "Stroud", "start_date": "2026-12-01",
        "app_state": "Undecided", "location_x": -2.2, "location_y": 51.7,
    }
    return {**rec, **over}


def collection(*records, fetched_at=None):
    out = job.merge({"features": []}, records, fetched_at)
    if not fetched_at:
        del out["fetched_at"]
    return out


def test_merge_adds_updates_and_keeps():
    prev = collection(record("a"), record("b"))
    out = job.merge(prev, [record("b", app_state="Permitted"), record("c")], "2026-12-24")
    status = {f["properties"]["ref"]: f["properties"]["status"] for f in out["features"]}
    assert status == {"a": "Undecided", "b": "Permitted", "c": "Undecided"}


def test_merge_without_location_keeps_old_point_and_skips_new():
    gone = {"location_x": None, "location_y": None}
    prev = collection(record("a"))
    out = job.merge(prev, [record("a", app_state="Rejected", **gone), record("b", **gone)], "x")
    assert len(out["features"]) == 1
    assert out["features"][0]["properties"]["status"] == "Rejected"
    assert out["features"][0]["geometry"]["coordinates"] == [-2.2, 51.7]


def test_merge_ignores_other_areas():
    assert collection(record(area_name="Swindon"))["features"] == []


def test_changed_since_uses_fetch_time_then_newest_application():
    assert job.changed_since(collection(record(), fetched_at="2026-12-24T05:17:00+00:00")) == "2026-12-22"
    assert job.changed_since(collection(record())) == "2026-11-29"


class FakeResponse:
    def __init__(self, body, status=200, headers=None):
        self.body, self.status_code, self.headers = body, status, headers or {}
        self.text = json.dumps(body)

    def json(self):
        return self.body


class FakeSession:
    def __init__(self, *responses):
        self.headers, self.responses, self.calls = {}, list(responses), []

    def get(self, url, params, timeout):
        self.calls.append(dict(params))
        return self.responses.pop(0)


def test_client_pages_and_includes_districts():
    session = FakeSession(
        FakeResponse({"records": [1, 2], "total": 3}), FakeResponse({"records": [3], "total": 3})
    )
    client = PlanItClient(session=session, delay=0)
    got = client.fetch_applications(
        "Gloucestershire", changed_start="2026-12-22", received_start="2025-12-23",
        include_sub_areas=True, page_size=2,
    )
    assert list(got) == [1, 2, 3]
    assert [c["page"] for c in session.calls] == [1, 2]
    assert "no_kin" not in session.calls[0]
    assert session.calls[1]["changed_start"] == "2026-12-22"
    assert session.calls[1]["start_date"] == "2025-12-23"


def test_client_waits_as_long_as_planit_asks(monkeypatch):
    waits = []
    monkeypatch.setattr("planning_dashboard.planit.time.sleep", waits.append)
    session = FakeSession(
        FakeResponse({}, 429, {"Retry-After": "120"}), FakeResponse({"records": []})
    )
    assert list(PlanItClient(session=session).fetch_applications("Stroud")) == []
    assert waits == [121]


def test_client_reports_planits_reason():
    session = FakeSession(FakeResponse({"error": "too large"}, 400))
    with pytest.raises(PlanItError, match="400.*too large"):
        list(PlanItClient(session=session).fetch_applications("Stroud", fields="uid"))
    assert session.calls[0]["select"] == "uid"


@pytest.mark.parametrize("error", [PlanItError("429"), RuntimeError("403")])
def test_failure_writes_nothing(tmp_path, monkeypatch, error):
    def fail(*a, **k):
        yield record("new")
        raise error

    monkeypatch.setattr(PlanItClient, "fetch_applications", fail)
    prev, out = tmp_path / "prev.json", tmp_path / "out.json"
    prev.write_text(json.dumps(collection(record())), encoding="utf-8")
    with pytest.raises(type(error)):
        job.main(["--previous", str(prev), "--output", str(out)])
    assert not out.exists()
