"""The Azure example must be deployable: things a plan accepts and Azure refuses."""
import ipaddress, itertools, re, unittest
from pathlib import Path

MAIN = (Path(__file__).resolve().parent.parent / "examples/azure-web-app/main.tf").read_text()


class Network(unittest.TestCase):
    def test_no_two_subnets_overlap(self):
        nets = [ipaddress.ip_network(n) for n in re.findall(r'address_prefixes\s*=\s*\["([^"]+)"\]', MAIN)]
        self.assertGreater(len(nets), 3)
        self.assertEqual([(str(a), str(b)) for a, b in itertools.combinations(nets, 2) if a.overlaps(b)], [])


if __name__ == "__main__":
    unittest.main()
