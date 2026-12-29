"""tenet compare with Compose: parts that run in one service share its connections."""
import sys, unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "tools"))
from drift import check


def service(*networks):
    return {"networks": list(networks), "internal-networks": list(networks), "unknown-networks": [],
            "mounts-docker-socket": False, "reaches-external-network": False}


def node(name, on=None):
    part = {"unique-id": name, "node-type": "service"}
    if on: part["metadata"] = [{"runtime": {"compose-service": on}}]
    return part


def paths(nodes, *connects):
    arch = {"nodes": nodes, "relationships": [
        {"unique-id": f"{a}-{b}", "relationship-type": {"connects": {"source": {"node": a}, "destination": {"node": b}}}}
        for a, b in connects]}
    inventory = {"vault": service("docker"), "proxy": service("docker")}
    return [f["message"] for f in check(arch, inventory, "compose") if f["kind"] == "path"]


class Shared(unittest.TestCase):
    PARTS = [node("api", "vault"), node("data", "vault"), node("proxy")]

    def test_a_connection_of_one_part_covers_the_others_in_its_service(self):
        self.assertEqual(paths(self.PARTS, ("api", "proxy")), [])
        self.assertEqual(paths(self.PARTS, ("proxy", "data")), [])

    def test_an_undocumented_path_is_said_once(self):
        found = paths(self.PARTS)
        self.assertEqual(len(found), 1, found)


if __name__ == "__main__":
    unittest.main()
