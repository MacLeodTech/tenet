"""SEC-PIN-01 on Kubernetes manifests, and SEC-SECRET-01 on Azure connection strings."""
import json, sys, tempfile, unittest
from pathlib import Path

import yaml

from test_kube import workload

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from enforce import run

control = lambda name: {"requirements": [json.loads((ROOT / f"controls/examples/{name}.control.json").read_text())]}
PINS = {"pinned": control("sec-pin-01")}


def images(name, *given, **pod):
    return workload(name, containers=[{"name": f"c{i}", "image": image} for i, image in enumerate(given)], **pod)


def judge(*objects, on="design", only="kubernetes", compose=None, manifests=True, controls=PINS):
    """(violations, not-verified notes), each as "element message"."""
    arch = {"nodes": [{"unique-id": n, "node-type": "service"} for n in ("api", "web")]}
    holder = arch if on == "design" else next(n for n in arch["nodes"] if n["unique-id"] == on)
    holder["controls"] = controls
    with tempfile.TemporaryDirectory() as folder:
        repo = Path(folder)
        (repo / "k8s.yaml").write_text(yaml.safe_dump_all(objects))
        if compose: (repo / "compose.yaml").write_text(compose)
        _, out = run(arch, repo, only=only, kubernetes=str(repo / "k8s.yaml") if manifests else None)
    return tuple([f"{f['element']} {f['message']}" for _, f in part] for part in (out, out.unverified))


class Pins(unittest.TestCase):
    def test_a_latest_or_untagged_image(self):
        for image in ("shop/api:latest", "shop/api", "registry:5000/api"):
            with self.subTest(image):
                found = judge(images("api", image))[0]
                self.assertEqual(len(found), 1, found)
                self.assertIn(f"Deployment api image '{image}'", found[0])

    def test_a_tag_or_a_digest(self):
        self.assertEqual(judge(images("api", "shop/api:1.4.2", "shop/api@sha256:" + "a" * 64))[0], [])

    def test_an_init_container(self):
        found = judge(images("api", "shop/api:1", initContainers=[{"name": "i", "image": "busybox"}]))[0]
        self.assertIn("image 'busybox'", found[0])

    def test_a_part_is_judged_by_its_own_workloads(self):
        found = judge(images("api", "shop/api:1"), images("web", "shop/web"), on="api")[0]
        self.assertEqual(found, [])
        self.assertIn("shop/web", judge(images("web", "shop/web"), on="web")[0][0])

    def test_a_part_with_no_workload_is_not_verified(self):
        found, noted = judge(images("web", "shop/web:1"), on="api")
        self.assertEqual(found, [])
        self.assertIn("no workload", " ".join(noted))

    def parts(self, *nodes, held=(), objects=(), on="shop"):
        arch = {"nodes": [{"unique-id": n, "node-type": kind, **({"metadata": [{"runtime": rt}]} if rt else {})}
                          for n, kind, rt in nodes], "relationships": []}
        if held:
            arch["relationships"] = [{"unique-id": "c", "relationship-type": {
                "composed-of": {"container": "shop", "nodes": list(held)}}}]
        next(n for n in arch["nodes"] if n["unique-id"] == on)["controls"] = PINS
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / "k8s.yaml").write_text(yaml.safe_dump_all(objects))
            _, out = run(arch, Path(folder), only="kubernetes", kubernetes=str(Path(folder) / "k8s.yaml"))
        return (" | ".join(f["message"] for _, f in out),
                " | ".join(f["message"] for _, f in out.unverified if f.get("unverified")))

    def test_each_workload_that_is_missing_is_said(self):
        shop = ("shop", "system", None), ("api", "service", None), ("worker", "service", None)
        noted = self.parts(*shop, held=("api", "worker"), objects=[images("api", "a:1")])[1]
        self.assertIn("'worker'", noted)
        self.assertNotIn("'shop'", noted)
        named = ("shop", "service", {"kubernetes-workload": ["api", "apj"]})
        self.assertIn("'apj'", self.parts(named, objects=[images("api", "a:1")])[1])

    def test_a_part_deployed_elsewhere_is_nothing_to_verify(self):
        for runtime in ({"compose-service": "db"}, {"terraform-address": "a.b"}, {"external": True}):
            with self.subTest(runtime):
                self.assertEqual(self.parts(("shop", "database", runtime), objects=[images("api", "a:1")]), ("", ""))

    def test_a_tag_that_is_no_version(self):
        for image in ("shop/api:", "shop/api:${TAG}", "reg/api:${TAG:-latest}", {"repository": "x"}):
            with self.subTest(image=image):
                self.assertEqual(len(judge(images("api", image))[0]), 1)
        self.assertEqual(judge(images("api", "${REGISTRY}/api:1.0"))[0], [])

    def test_manifests_no_control_reads_are_said(self):
        arch = {"nodes": [{"unique-id": "api", "node-type": "service"}]}
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / "k8s.yaml").write_text(yaml.safe_dump_all([images("api", "a")]))
            _, out = run(arch, Path(folder), kubernetes=str(Path(folder) / "k8s.yaml"))
        self.assertIn("no control here reads the Kubernetes manifests", " ".join(f["message"] for _, f in out.unverified))

    def test_check_takes_manifests_where_there_is_no_compose_file(self):
        self.assertEqual(judge(images("api", "shop/api:1"), only=None), ([], []))
        self.assertIn("shop/api:latest", judge(images("api", "shop/api:latest"), only=None)[0][0])

    def test_a_compose_file_is_still_judged_beside_them(self):
        found = judge(images("api", "shop/api:1"), only=None, compose="services:\n  db:\n    image: postgres\n")[0]
        self.assertEqual(len(found), 1, found)
        self.assertIn("service 'db'", found[0])

    def test_without_either_it_still_fails(self):
        self.assertIn("compose.yaml not found", judge(only=None, manifests=False)[0][0])


class AzureKeys(unittest.TestCase):
    def found(self, line):
        arch = {"nodes": [], "controls": {"secrets": control("sec-secret-01")}}
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / "config.js").write_text(line + "\n")
            _, out = run(arch, Path(folder))
        return [f["message"] for _, f in out]

    def test_storage_and_messaging_keys(self):
        for line in (f"AccountName=a;AccountKey={'Ab1+' * 21}Ab==", f"SharedAccessKeyName=n;SharedAccessKey={'Ab1/' * 10}Abc="):
            with self.subTest(line[:20]):
                self.assertTrue(self.found(line))

    def test_what_is_not_a_key(self):
        emulator = "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw=="
        cosmos = "C2y6yDjf5/R+ob0N8A7Cgv30VRDJIWEHLM+4QDU5DE2nQ9nDuVTqobD4b8mGGyPMbIZnqyMsEcaGQy67XIw/Jw=="
        for line in (f"AccountName=devstoreaccount1;AccountKey={emulator}", "AccountKey=${STORAGE_KEY}",
                     f"AccountEndpoint=https://localhost:8081/;AccountKey={cosmos}", f"AccountKey={'x' * 44}",
                     "AccountKey=REPLACEWITHYOURSTORAGEACCOUNTKEYFROMTHEPORTAL",
                     "SharedAccessKey=/run/secrets/azure/servicebus/sharedaccesskey/value",
                     "{AccountKey=configurationStorageAccountPrimaryKeyValue}",
                     "AccountKey=<your key>", "SharedAccessKeyName=RootManageSharedAccessKey"):
            with self.subTest(line):
                self.assertEqual(self.found(line), [])


if __name__ == "__main__":
    unittest.main()
