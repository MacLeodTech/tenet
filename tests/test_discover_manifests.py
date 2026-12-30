import sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from discover import discover, written
from drift import InputError

RENDERED = """---
# Source: shop/templates/secret.yaml
apiVersion: v1
kind: Secret
metadata: {name: shop-secret}
data: {password: aHVudGVyMg==}
stringData: {url: "https://hunter2.example.org/hunter2", token: hunter2}
---
# Source: shop/templates/config.yaml
apiVersion: v1
kind: ConfigMap
metadata: {name: shop-config}
data:
  UPSTREAM_URL: https://hunter2.example.net
  template: "{{ .hunter2 }}"
  rules: |
    summary: {{ $labels.instance }}
---
# Source: shop/templates/api.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: api
  namespace: shop
spec:
  template:
    metadata: {labels: {app: api}}
    spec:
      containers:
        - image: registry.example.com/api:1
          env:
            - {name: DATABASE_URL, value: "postgres://admin:hunter2@db:5432/hunter2?sslmode=hunter2"}
            - {name: API_TOKEN, value: hunter2}
            - {name: DB_HOST, value: hunter2}
            - {name: PAY_URL, value: "https://pay.example.com/v1?key=hunter2"}
            - name: OTHER
              valueFrom: {secretKeyRef: {name: shop-secret, key: password}}
---
# Source: shop/charts/postgresql/templates/db.yaml
apiVersion: apps/v1
kind: StatefulSet
metadata: {name: db}
spec:
  template:
    metadata: {labels: {app: db}}
    spec: {containers: [{image: postgres:16, env: [{name: POSTGRES_PASSWORD, value: hunter2}]}]}
---
apiVersion: v1
kind: Service
metadata: {name: db}
spec: {selector: {app: db}}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: web}
spec: {template: {spec: {containers: [{image: nginx, env: [{name: API_URL, value: "http://api"}]}]}}}
"""


def found(rendered=RENDERED, files=None, name="rendered.yaml", encoding="utf-8"):
    files = files or {}
    with tempfile.TemporaryDirectory() as folder:
        repo = Path(folder) / "repo"
        repo.mkdir()
        for file, text in files.items():
            (repo / file).parent.mkdir(parents=True, exist_ok=True)
            (repo / file).write_text(text)
        (Path(folder) / name).write_text(rendered, encoding=encoding)
        return discover(repo, sorted(files), manifests=Path(folder) / name)


class Manifests(unittest.TestCase):
    def test_workloads_are_parts_with_their_lines_and_types(self):
        parts = {p.key: p for p in found().parts}
        self.assertEqual({k: (p.type, p.certainty) for k, p in parts.items()},
                         {"api": ("service", "fact"), "db": ("database", "fact"), "web": ("service", "fact"),
                          "pay-example-com": ("service", "guess")})
        self.assertEqual(parts["api"].runtime, {"kubernetes-workload": "Deployment/api"})
        self.assertEqual((parts["api"].file, parts["api"].line),
                         ("rendered.yaml", RENDERED.splitlines().index("kind: Deployment") + 1))

    def test_settings_give_connections(self):
        links = {(l.source, l.target): (l.protocol, l.certainty) for l in found().links}
        self.assertEqual(links, {("api", "db"): ("TCP", "fact"), ("web", "api"): ("HTTP", "fact"),
                                 ("api", "pay-example-com"): ("HTTPS", "guess")})

    def test_settings_named_from_a_config_map_give_connections_and_keep_nothing_else(self):
        one = found("""apiVersion: v1
kind: ConfigMap
metadata: {name: conf}
data: {redis.server: "cache:6379", PASSWORD: hunter2, DB_URL: "postgres://u:hunter2@db/x"}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: api}
spec: {template: {spec: {containers: [{image: x, env: [
  {name: REDIS_SERVER, valueFrom: {configMapKeyRef: {name: conf, key: redis.server}}},
  {name: GONE_URL, valueFrom: {configMapKeyRef: {name: conf, key: missing}}}]}]}}}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: worker}
spec: {template: {spec: {containers: [{image: x, envFrom: [{configMapRef: {name: conf}}]}]}}}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: cache}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: db}
""")
        self.assertEqual(sorted((l.source, l.target) for l in one.links), [("api", "cache"), ("worker", "cache"), ("worker", "db")])
        self.assertNotIn("hunter2", repr(one) + repr(written(one)))

    def test_a_job_helm_runs_only_on_install_is_a_guess(self):
        one = found("""apiVersion: apps/v1
kind: Deployment
metadata: {name: api}
---
apiVersion: batch/v1
kind: Job
metadata: {name: setup, annotations: {"helm.sh/hook": pre-install}}
""")
        self.assertEqual({p.key: p.certainty for p in one.parts}, {"api": "fact", "setup": "guess"})

    def test_what_a_known_operator_creates_is_a_part(self):
        one = found("""apiVersion: apps/v1
kind: Deployment
metadata: {name: operator}
---
apiVersion: monitoring.coreos.com/v1
kind: Prometheus
metadata: {name: metrics}
---
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata: {name: orders}
---
apiVersion: example.com/v1
kind: Cluster
metadata: {name: other}
""")
        self.assertEqual({p.key: (p.type, p.runtime) for p in one.parts if p.key != "operator"},
                         {"metrics": ("service", {}), "orders": ("database", {})})

    def test_no_secret_or_value_is_kept(self):
        one = found()
        text = repr(one) + repr(written(one))
        for value in ("hunter2", "aHVudGVyMg", "admin", "sslmode", "shop-secret"):
            self.assertNotIn(value, text)

    def test_the_namespace_and_the_chart_are_recorded(self):
        parts = {p.key: p for p in found().parts}
        self.assertEqual({i[1] for i in parts["api"].ids}, {"shop"})
        self.assertEqual(parts["api"].rule, "kubernetes workload from shop/templates/api.yaml")
        self.assertEqual(parts["db"].rule, "kubernetes workload from shop/charts/postgresql/templates/db.yaml")
        self.assertEqual(parts["web"].rule, "kubernetes workload")   # as kustomize writes it

    def test_the_repository_manifests_give_way_to_the_rendered_ones(self):
        base = ("apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: unprefixed}\n"
                "spec: {template: {spec: {containers: [{image: x, env: [{name: A, value: 'http://old.example.com'}]}]}}}\n")
        chart = "apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: {{ .Release.Name }}}\n"
        one = found(files={"base/api.yaml": base, "chart/templates/api.yaml": chart})
        self.assertNotIn("unprefixed", [p.key for p in one.parts])
        self.assertNotIn("old-example-com", [p.key for p in one.parts])
        self.assertEqual(dict(one.unread), {"base/api.yaml": "--manifests is read instead",
                                            "chart/templates/api.yaml": "--manifests is read instead"})

    def test_a_list_is_opened_and_windows_text_is_read(self):
        listed = ("apiVersion: v1\nkind: List\nitems:\n- apiVersion: apps/v1\n  kind: Deployment\n"
                  "  metadata: {name: one}\n")
        self.assertEqual([p.key for p in found(listed, encoding="utf-16").parts], ["one"])

    def test_a_file_that_is_no_rendered_manifest_is_refused_without_quoting_it(self):
        for text, said in (("kind: Deployment\nmetadata: {name: {{ .hunter2 }}}\napiVersion: v1\n", "render it first"),
                           ("a: [hunter2\n", "not valid YAML"),
                           ("apiVersion: v1\nkind: Secret\nmetadata: {name: hunter2}\n", "no workload")):
            with self.subTest(said=said), self.assertRaises(InputError) as raised:
                found(text)
            self.assertIn(said, str(raised.exception))
            self.assertNotIn("hunter2", str(raised.exception))

    def test_a_missing_file_is_named(self):
        with self.assertRaisesRegex(InputError, "gone.yaml: cannot be read"):
            discover(ROOT, [], manifests=ROOT / "gone.yaml")


if __name__ == "__main__":
    unittest.main()
