"""Tests for the offline airport snapshot generator."""

import csv
import importlib.util
import sys
import unittest
from io import BytesIO, StringIO
from pathlib import Path
from unittest.mock import patch
from urllib.error import URLError

spec = importlib.util.spec_from_file_location(
    "update_airport_locations", Path(__file__).with_name("update-airport-locations.py")
)
assert spec and spec.loader
generator = importlib.util.module_from_spec(spec)
spec.loader.exec_module(generator)


class AirportLocationsTest(unittest.TestCase):
    def test_render_fixed_csv(self):
        rows = csv.DictReader(StringIO(
            """type,iata_code,latitude_deg,longitude_deg,municipality,scheduled_service
large_airport,ZZZ,38,42,Şırnak,yes
closed,OLD,1,2,Closed City,yes
small_airport,,1,2,No Code,yes
small_airport,ab1,1,2,Invalid Code,yes
large_airport,CUI,4.666667,-72,  Bogotá (West),yes
large_airport,CUI,4.666667,-72,  Bogotá (West),yes
large_airport,DUP,10,20,Second City,yes
large_airport,DUP,11,21,Bogotá,yes
small_airport,NSD,8,9,No Schedule,no
large_airport,AAA,1,2,Bogotá,yes
"""
        ))

        self.assertEqual(
            generator.render(rows, "fixture"),
            """{
  "source": "fixture",
  "airports": {
    "AAA": [1.0, 2.0],
    "CUI": [4.666667, -72.0],
    "NSD": [8.0, 9.0],
    "ZZZ": [38.0, 42.0]
  },
  "cities": {
    "bogotá": ["AAA", "CUI", "DUP"],
    "second city": ["DUP"],
    "şırnak": ["ZZZ"]
  }
}
""",
        )

    def test_download_failure_exits_with_remedy(self):
        with (
            patch.object(sys, "argv", ["update-airport-locations.py", "0" * 40]),
            patch.object(generator, "urlopen", side_effect=URLError("offline")),
            self.assertRaises(SystemExit) as failure,
        ):
            generator.main()

        self.assertIn("URLError", str(failure.exception.code))
        self.assertIn(
            "Verify the OurAirports commit SHA, the connection, the CSV columns and write access to lib/.",
            str(failure.exception.code),
        )

    def test_truncated_row_exits_with_remedy_without_writing_snapshot(self):
        response = BytesIO(
            b"type,iata_code,latitude_deg,longitude_deg,municipality,scheduled_service\n"
            b"large_airport,AAA,1,2,Test City,yes\n"
            b"large_airport\n"
        )
        with (
            patch.object(sys, "argv", ["update-airport-locations.py", "0" * 40]),
            patch.object(generator, "urlopen", return_value=response),
            patch.object(Path, "write_text") as write_snapshot,
            self.assertRaises(SystemExit) as failure,
        ):
            generator.main()

        diagnostic = str(failure.exception.code)
        self.assertIn("Could not regenerate airport-locations.json: ValueError", diagnostic)
        self.assertIn("CSV data row 2", diagnostic)
        self.assertIn("iata_code, latitude_deg, longitude_deg, municipality, scheduled_service", diagnostic)
        self.assertIn(
            "Verify the OurAirports commit SHA, the connection, the CSV columns and write access to lib/.",
            diagnostic,
        )
        write_snapshot.assert_not_called()
