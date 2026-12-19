"""Builds live-ids.json for the DePaul commute planner.

For every stop in transit.json (same order), the ID the live-time services use:
  "t30233"  = CTA train platform (Train Tracker stpid, one direction)
  "b1224"   = CTA bus stop (Bus Tracker stpid)
  "mGENEVA" = Metra station (GTFS stop_id)
  ""        = no live data (Pace, or no match)

Reads the official timetables straight from the zips in the data folder
(default ../DePaul-Transit-Data: cta/google_transit.zip, metra/schedule.zip);
nothing needs unzipping. The zips are large, so they stay out of the repo.
Re-run whenever transit.json is rebuilt:

    python build_live_ids.py              # use the zips already here
    python build_live_ids.py --download   # fetch fresh zips first
"""
import argparse
import csv
import io
import json
import math
import re
import urllib.request
import zipfile
from collections import defaultdict
from pathlib import Path

SITE = Path(__file__).resolve().parent
DATA = SITE.parent / "DePaul-Transit-Data"
FEEDS = {
    "cta": ("https://www.transitchicago.com/downloads/sch_data/google_transit.zip", "google_transit.zip"),
    "metra": ("https://schedules.metrarail.com/gtfs/schedule.zip", "schedule.zip"),
}


def download(data: Path) -> None:
    for agency, (url, name) in FEEDS.items():
        dest = data / agency / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        print(f"downloading {url} ...")
        req = urllib.request.Request(url, headers={"User-Agent": "transit-data-builder"})
        with urllib.request.urlopen(req, timeout=300) as r:
            body = r.read()
        tmp = dest.with_suffix(".part")
        tmp.write_bytes(body)
        zipfile.ZipFile(tmp).testzip()  # fail before replacing a good zip with a broken one
        tmp.replace(dest)
        print(f"  {dest} ({len(body) / 1024 / 1024:.1f} MB)")


def gtfs_rows(zip_path: Path, name: str):
    """Yield dict rows of one GTFS table, streamed from the zip."""
    with zipfile.ZipFile(zip_path) as z:
        entry = next(n for n in z.namelist() if n.rsplit("/", 1)[-1] == name)
        with z.open(entry) as f:
            for row in csv.DictReader(io.TextIOWrapper(f, encoding="utf-8-sig", newline="")):
                yield {k.strip(): (v or "").strip() for k, v in row.items() if k}


def norm(s: str) -> str:
    return re.sub(r"[^a-z0-9]", "", s.lower())


def meters(a, b, c, d) -> float:
    return math.hypot((a - c) * 111000, (b - d) * 83000)


class Grid:
    """~100 m cells; a lookup checks the cell and its 8 neighbours."""

    def __init__(self):
        self.cells = defaultdict(list)

    def add(self, o):
        self.cells[(math.floor(o["la"] * 1000), math.floor(o["lo"] * 1000))].append(o)

    def within(self, la, lo, m):
        a, b = math.floor(la * 1000), math.floor(lo * 1000)
        hits = []
        for i in (-1, 0, 1):
            for j in (-1, 0, 1):
                for o in self.cells.get((a + i, b + j), ()):
                    d = meters(la, lo, o["la"], o["lo"])
                    if d <= m:
                        hits.append((d, o))
        hits.sort(key=lambda h: h[0])
        return [o for _, o in hits]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--transit", type=Path, default=SITE / "transit.json")
    ap.add_argument("--data", type=Path, default=DATA)
    ap.add_argument("--out", type=Path, default=SITE / "live-ids.json")
    ap.add_argument("--download", action="store_true", help="fetch fresh CTA and Metra timetables first")
    args = ap.parse_args()

    if args.download:
        download(args.data)
    cta_zip = args.data / "cta" / FEEDS["cta"][1]
    metra_zip = args.data / "metra" / FEEDS["metra"][1]

    T = json.loads(args.transit.read_text(encoding="utf-8"))
    stops, routes, patterns = T["stops"], T["routes"], T["patterns"]
    NS = len(stops)
    print(f"transit.json: {NS} stops, {len(patterns)} patterns")

    # ---------- CTA ----------
    by_id, bus, plat = {}, Grid(), Grid()
    for s in gtfs_rows(cta_zip, "stops.txt"):
        if s.get("location_type", "0") not in ("", "0"):
            continue
        o = {"id": s["stop_id"], "name": s["stop_name"], "la": float(s["stop_lat"]), "lo": float(s["stop_lon"])}
        by_id[o["id"]] = o
        (plat if s.get("parent_station") else bus).add(o)

    # which train platform follows which, from the timetable
    rail_routes = {r["route_id"] for r in gtfs_rows(cta_zip, "routes.txt") if r["route_type"] == "1"}
    rail_trips = {t["trip_id"] for t in gtfs_rows(cta_zip, "trips.txt") if t["route_id"] in rail_routes}
    p_next, p_prev = defaultdict(set), defaultdict(set)
    last_trip = last_stop = ""
    for st in gtfs_rows(cta_zip, "stop_times.txt"):
        trip = st["trip_id"]
        if trip not in rail_trips:
            last_trip = ""
            continue
        s = st["stop_id"]
        if trip == last_trip and last_stop:
            p_next[last_stop].add(s)
            p_prev[s].add(last_stop)
        last_trip, last_stop = trip, s
    print(f"CTA: {len(rail_trips)} train trips, {len(p_next)} platforms with a next stop")

    # neighbours of each transit.json stop along CTA train patterns, as positions
    t_next, t_prev = defaultdict(list), defaultdict(list)
    for p in patterns:
        r = routes[p["r"]]
        if r[0] != "cta" or r[4] != 1:
            continue
        seq = p["s"]
        for i, s in enumerate(seq):
            if i + 1 < len(seq):
                t_next[s].append((stops[seq[i + 1]][1], stops[seq[i + 1]][2]))
            if i > 0:
                t_prev[s].append((stops[seq[i - 1]][1], stops[seq[i - 1]][2]))

    def neighbour_match(plat_ids, positions):
        for x in plat_ids:
            q = by_id.get(x)
            if q and any(meters(q["la"], q["lo"], la, lo) <= 150 for la, lo in positions):
                return True
        return False

    # ---------- Metra ----------
    metra = Grid()
    for s in gtfs_rows(metra_zip, "stops.txt"):
        metra.add({"id": s["stop_id"], "name": s["stop_name"], "la": float(s["stop_lat"]), "lo": float(s["stop_lon"])})

    # ---------- match ----------
    ids = [""] * NS
    stat = dict(t=0, b=0, m=0, mt=0, mb=0, mm=0, pace=0)
    for i, (nm, la, lo, ag, *_) in enumerate(stops):
        la, lo = float(la), float(lo)
        if ag == "pace":
            stat["pace"] += 1
            continue
        if ag == "metra":
            hit = next(iter(metra.within(la, lo, 300)), None)
            if hit:
                ids[i] = "m" + hit["id"]; stat["m"] += 1
            else:
                stat["mm"] += 1
            continue
        if i in t_next or i in t_prev:
            # train: the platform here whose next (or, at a terminal, previous) platform is this stop's neighbour
            hit = None
            for c in plat.within(la, lo, 120):
                if t_next[i] and p_next.get(c["id"]):
                    if neighbour_match(p_next[c["id"]], t_next[i]):
                        hit = c; break
                elif not t_next[i] and p_prev.get(c["id"]):
                    if neighbour_match(p_prev[c["id"]], t_prev[i]):
                        hit = c; break
            if hit:
                ids[i] = "t" + hit["id"]; stat["t"] += 1
            else:
                stat["mt"] += 1
            continue
        # bus: same name within 40 m, otherwise the only stop within 15 m
        near = bus.within(la, lo, 40)
        hit = next((o for o in near if norm(o["name"]) == norm(nm)), None)
        if not hit:
            close = [o for o in near if meters(la, lo, o["la"], o["lo"]) <= 15]
            if len(close) == 1:
                hit = close[0]
        if hit:
            ids[i] = "b" + hit["id"]; stat["b"] += 1
        else:
            stat["mb"] += 1

    args.out.write_text(json.dumps({"n": NS, "ids": ids}, separators=(",", ":")), encoding="utf-8")
    print("matched: trains {t} (missed {mt}), buses {b} (missed {mb}), Metra {m} (missed {mm}), "
          "Pace {pace} (no live data)".format(**stat))
    print(f"wrote {args.out} ({round(args.out.stat().st_size / 1024)} KB)")

    write_metra_sched(metra_zip, args.out.with_name("metra-sched.json"))


def b36(n: int, width: int) -> str:
    digits = "0123456789abcdefghijklmnopqrstuvwxyz"
    s = ""
    for _ in range(width):
        n, r = divmod(n, 36)
        s = digits[r] + s
    if n:
        raise ValueError("number too big for its width")
    return s


def write_metra_sched(metra_zip: Path, out: Path) -> None:
    """metra-sched.json: every Metra trip's scheduled departure at each stop, so the live relay
    (live-worker.js) can say exactly how late a train is. Metra's live feed uses the same trip IDs.

    {"stops": [stop_id, ...], "trips": {trip_id: code}} where code is, per stop in order,
    2 base-36 digits of stop index, then the time: 3 digits of minutes after midnight for the
    first stop, 2 digits of minutes since the previous stop after that. Strings keep it small
    and quick for the relay to read; it decodes only the trips it needs.
    """
    rows = defaultdict(list)
    for st in gtfs_rows(metra_zip, "stop_times.txt"):
        t = st.get("departure_time") or st.get("arrival_time")
        if not t:
            continue
        h, m, *_ = t.split(":")
        rows[st["trip_id"]].append((int(st.get("stop_sequence") or 0), st["stop_id"], int(h) * 60 + int(m)))
    stop_list = sorted({s for r in rows.values() for _, s, _ in r})
    ix = {s: i for i, s in enumerate(stop_list)}
    trips = {}
    for tid, r in rows.items():
        r.sort()
        code, last = [], None
        for _, s, m in r:
            code.append(b36(ix[s], 2) + (b36(m, 3) if last is None else b36(m - last, 2)))
            last = m
        trips[tid] = "".join(code)
    out.write_text(json.dumps({"stops": stop_list, "trips": trips}, separators=(",", ":")), encoding="utf-8")
    print(f"wrote {out}: {len(trips)} Metra trips ({round(out.stat().st_size / 1024)} KB)")


if __name__ == "__main__":
    main()
