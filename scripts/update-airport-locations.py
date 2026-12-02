"""Regenerate the offline airport location index from a pinned OurAirports revision."""

import csv
import json
import re
import sys
from collections import defaultdict
from collections.abc import Iterable
from http.client import HTTPException
from io import TextIOWrapper
from pathlib import Path
from urllib.request import urlopen


def index(entries):
    return ",\n".join(f"    {json.dumps(name, ensure_ascii=False)}: {json.dumps(value)}"
                      for name, value in sorted(entries))


def render(rows: Iterable[dict[str, str]], source: str) -> str:
    required = ("type", "iata_code", "latitude_deg", "longitude_deg", "municipality", "scheduled_service")
    by_code = defaultdict(set)
    by_city = defaultdict(set)
    for row_number, row in enumerate(rows, start=1):
        missing = [column for column in required if row.get(column) is None]
        if missing:
            raise ValueError(f"CSV data row {row_number} is missing required cells: {', '.join(missing)}")

        code = row["iata_code"]
        if row["type"] == "closed" or not re.fullmatch(r"[A-Z]{3}", code):
            continue

        by_code[code].add((float(row["latitude_deg"]), float(row["longitude_deg"])))
        city = re.sub(r"\s*\([^()]*\)$", "", row["municipality"]).strip().lower()
        if city and row["scheduled_service"] == "yes":
            by_city[city].add(code)

    coords = index((code, next(iter(values))) for code, values in by_code.items() if len(values) == 1)
    cities = index((city, sorted(codes)) for city, codes in by_city.items())
    return f'{{\n  "source": "{source}",\n  "airports": {{\n{coords}\n  }},\n  "cities": {{\n{cities}\n  }}\n}}\n'


def main() -> None:
    if len(sys.argv) != 2 or not re.fullmatch(r"[0-9a-f]{40}", sys.argv[1]):
        sys.exit("Usage: python3 scripts/update-airport-locations.py <OurAirports commit SHA>")

    root = Path(__file__).resolve().parents[1]
    source = f"https://raw.githubusercontent.com/davidmegginson/ourairports-data/{sys.argv[1]}/airports.csv"
    try:
        with urlopen(source, timeout=60) as response:
            snapshot = render(csv.DictReader(TextIOWrapper(response, encoding="utf-8")), source)
        (root / "lib/airport-locations.json").write_text(snapshot, encoding="utf-8")
    except (OSError, HTTPException, csv.Error, KeyError, ValueError) as error:
        sys.exit(
            f"Could not regenerate airport-locations.json: {type(error).__name__}: {error}. "
            "Verify the OurAirports commit SHA, the connection, the CSV columns and write access to lib/."
        )


if __name__ == "__main__":
    main()
