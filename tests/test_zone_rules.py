"""SEC-ZONE-01 to 04: rules on the borders between zones and environments."""
import sys, unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
import enforce


class ZoneRules(unittest.TestCase):
    def test_a_design_without_zones_is_not_verified(self):
        requirement = {"config": {"control-id": "SEC-ZONE-01",
                                  "enforcement": [{"check": "zone-rule", "rule": "non-production-to-production", "message": "m"}]}}
        arch = {"nodes": [], "relationships": [], "controls": {"zone": {"requirements": [requirement]}}}
        _, out = enforce.run(arch, Path("."), model_only=True)
        self.assertEqual(list(out), [])
        self.assertEqual([f["message"] for _, f in out.unverified], ["m [not verified: the design has no zones]"])
        self.assertTrue(out.unverified[0][1]["unverified"])


if __name__ == "__main__":
    unittest.main()
