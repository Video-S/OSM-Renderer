"""Offline checksum and cache-reuse checks for the pinned download helper."""

import hashlib
import pathlib
import tempfile
import unittest
from unittest.mock import patch

from download import BASE, fetch


class CacheTest(unittest.TestCase):
    def test_valid_cached_tile_and_mismatch(self):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d) / "tile.json.gz"
            p.write_bytes(b"fixture")
            sha = hashlib.sha256(b"fixture").hexdigest()
            with patch("download.subprocess.run") as net:
                self.assertEqual(fetch(BASE + "tile.json.gz", p, sha), p)
                net.assert_not_called()
                p.write_bytes(b"corrupted")
                with self.assertRaisesRegex(ValueError, "Bad cache"):
                    fetch(BASE + "tile.json.gz", p, sha)
                net.assert_not_called()

    def test_failed_checksum_does_not_publish(self):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d) / "tile.json.gz"

            def mock_curl(args, check):
                pathlib.Path(args[-1]).write_bytes(b"bad")

            with patch("download.subprocess.run", side_effect=mock_curl):
                with self.assertRaisesRegex(ValueError, "Checksum failed"):
                    fetch(BASE + "tile.json.gz", p, "0" * 64)
            self.assertFalse(p.exists())


if __name__ == "__main__":
    unittest.main()
