"""Regenerate the offline airport location index from a pinned OurAirports revision."""

import csv
import json
import re
import sys
from collections import defaultdict
from io import TextIOWrapper
from pathlib import Path
from urllib.request import urlopen


if len(sys.argv) != 2 or not re.fullmatch(r"[0-9a-f]{40}", sys.argv[1]):
    sys.exit("Usage: python3 scripts/update-airport-locations.py <OurAirports commit SHA>")

root = Path(__file__).resolve().parents[1]
source = f"https://raw.githubusercontent.com/davidmegginson/ourairports-data/{sys.argv[1]}/airports.csv"
with urlopen(source, timeout=60) as response:
    airports = [
        row for row in csv.DictReader(TextIOWrapper(response, encoding="utf-8"))
        if row["type"] != "closed" and re.fullmatch(r"[A-Z]{3}", row["iata_code"])
    ]

by_code = defaultdict(set)
by_city = defaultdict(set)
for row in airports:
    code = row["iata_code"]
    by_code[code].add((float(row["latitude_deg"]), float(row["longitude_deg"])))
    city = re.sub(r"\s*\([^()]*\)$", "", row["municipality"]).strip().lower()
    if city and row["scheduled_service"] == "yes":
        by_city[city].add(code)


def index(entries):
    return ",\n".join(f"    {json.dumps(name, ensure_ascii=False)}: {json.dumps(value)}"
                      for name, value in sorted(entries))


coords = index((code, next(iter(values))) for code, values in by_code.items() if len(values) == 1)
cities = index((city, sorted(codes)) for city, codes in by_city.items())
(root / "lib/airport-locations.json").write_text(
    f'{{\n  "source": "{source}",\n  "airports": {{\n{coords}\n  }},\n  "cities": {{\n{cities}\n  }}\n}}\n',
    encoding="utf-8",
)
