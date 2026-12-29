"""SEC-DATA-01 judges a data store run by Compose."""
import json, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from enforce import run

CONTROL = json.loads((ROOT / "controls/examples/sec-data-01.control.json").read_text())
PRIVATE_PLAN = {"values": {"root_module": {"resources": [
    {"address": "aws_db_instance.a", "type": "aws_db_instance", "values": {"publicly_accessible": False}}]}}}


def judge(text=None, plan=None, runtime=None, **options):
    node = {"unique-id": "db", "node-type": "database", "controls": {"data": {"requirements": [CONTROL]}}}
    if runtime:
        node["metadata"] = [{"runtime": runtime}]
    with tempfile.TemporaryDirectory() as folder:
        repo = Path(folder)
        if text is not None:
            (repo / "compose.yaml").write_text(text)
        if plan is not None:
            (repo / "plan.json").write_text(json.dumps(plan))
            options["tfshow"] = str(repo / "plan.json")
        _, violations = run({"nodes": [node]}, repo, **options)
    # Encryption is the other question of this control: tests/test_encryption.py.
    return tuple([f["message"] for _, f in found if "public" in f["message"] and "not tied" not in f["message"]]
                 for found in (violations, violations.unverified))


def db(body):
    return "services:\n  db:\n    image: x:1\n" + body


class ComposeDataStores(unittest.TestCase):
    def violation(self, saying, *args, **options):
        found, _ = judge(*args, **options)
        self.assertEqual(len(found), 1, found)
        self.assertIn(saying, found[0])

    def passes(self, *args, **options):
        found, _ = judge(*args, **options)
        self.assertEqual(found, [])

    def test_no_ports_or_loopback_only_passes(self):
        self.passes(db(""))
        self.passes(db("    expose: ['5432']\n"))
        self.passes(db("    ports: ['127.0.0.1:5432:5432', '[::1]:5433:5432']\n"))
        self.passes(db("    ports: [{target: 5432, published: 5432, host_ip: 127.0.0.1}]\n"))

    def test_published_port_fails(self):
        for port in ("'5432:5432'", "'5432'", "'0.0.0.0:5432:5432'", "'192.168.1.5:5432:5432'",
                     "'${BIND}:5432:5432'", "{target: 5432, published: 5432}"):
            self.violation("publishes", db(f"    ports: [{port}]\n"))

    def test_host_network_fails(self):
        self.violation("host", db("    network_mode: host\n"))

    def test_borrowed_network_is_judged_by_its_owner(self):
        self.violation("publishes", "services:\n  db: {image: x, network_mode: 'service:side'}\n"
                                    "  side: {image: y, ports: ['5432:5432']}\n")
        self.violation("not in this file", db("    network_mode: 'container:other'\n"))

    def test_runtime_names_the_service(self):
        self.violation("publishes", "services:\n  pg: {image: x, ports: ['5432:5432']}\n",
                       runtime={"compose-service": "pg"})

    def test_nothing_to_judge_is_not_a_pass(self):
        self.violation("could not be judged")
        self.violation("could not be judged", "services:\n  web: {image: x}\n")

    def test_either_source_is_enough_and_the_other_is_reported(self):
        for args in ((db(""), None), (None, PRIVATE_PLAN), ("services:\n  web: {image: x}\n", PRIVATE_PLAN)):
            found, notes = judge(*args)
            self.assertEqual(found, [], args)
            self.assertEqual(len(notes), 1, notes)
            self.assertIn("not verified", notes[0])

    def test_one_source_passing_does_not_hide_the_other_failing(self):
        self.violation("publishes", db("    ports: ['5432:5432']\n"), PRIVATE_PLAN)

    def test_named_compose_file_must_exist(self):
        self.violation("nope.yaml not found", None, PRIVATE_PLAN, compose="nope.yaml")

    def test_only_one_input_reports_what_it_cannot_judge(self):
        found, notes = judge("services:\n  web: {image: x}\n", only="compose")
        self.assertEqual(found, [])
        self.assertIn("not verified", notes[0])


if __name__ == "__main__":
    unittest.main()
