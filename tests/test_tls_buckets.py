"""SEC-TLS-01: S3 bucket policies that refuse requests without TLS, and AWS managed Kafka."""
import json, re, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from enforce import run

CONTROL = json.loads((ROOT / "controls/examples/sec-tls-01.control.json").read_text())
ARCH = {"nodes": [{"unique-id": "files", "node-type": "database", "controls": {"tls": {"requirements": [CONTROL]}}}]}
TLS = "TLS 1.2 or higher must be enforced"
BUCKET, POLICY, DOCUMENT = "aws_s3_bucket.b", "aws_s3_bucket_policy.p", "data.aws_iam_policy_document.d"
UNKNOWN = object()


def ref(*names):
    return {"references": list(names)}


def constant(value):
    return {"constant_value": value}


def statement(effect="Deny", actions=("s3:*",), who=("*",), variable="aws:SecureTransport", value="false",
              kind="*", **more):
    """A statement as a plan holds it for a document that is read at apply."""
    return {"effect": effect, "actions": list(actions) if isinstance(actions, tuple) else actions,
            "principals": [{"type": kind, "identifiers": list(who) if isinstance(who, tuple) else who}],
            "condition": [{"test": "Bool", "variable": variable, "values": [value]}],
            "resources": [UNKNOWN], **more}


def text(name="shop", **changes):
    one = {"Effect": "Deny", "Principal": "*", "Action": "s3:*", "Resource": [f"arn:aws:s3:::{name}/*"],
           "Condition": {"Bool": {"aws:SecureTransport": "false"}}, **changes}
    return json.dumps({"Version": "2012-10-17", "Statement": [one]})


def split(value):
    """A value as a plan splits it: (what is known, the mask of what is not)."""
    if value is UNKNOWN: return None, True
    if isinstance(value, dict):
        parts = {k: split(v) for k, v in value.items()}
        return ({k: known for k, (known, _) in parts.items() if value[k] is not UNKNOWN},
                {k: mask for k, (_, mask) in parts.items() if mask not in (False, {}, [])})
    if isinstance(value, list):
        parts = [split(v) for v in value]
        return [known for known, _ in parts], [mask for _, mask in parts]
    return value, False


def judge(resources, config=None, loops=None, written=True, calls=None):
    """resources: {address: values}. config: {block: expressions}. (violations, not-verified notes)."""
    planned, changes = [], []
    for address, values in resources.items():
        pieces = address.split("[\"")[0].split(".")
        kind = re.sub(r"\[.*", "", address.split(".")[-2])
        mode = "data" if "data" in pieces else "managed"
        known, unknown = split(values)
        planned.append({"address": address, "mode": mode, "type": kind, "values": known})
        changes.append({"address": address, "change": {"actions": ["read" if mode == "data" else "create"],
                                                       "after_unknown": unknown}})
    plan = {"planned_values": {"root_module": {"resources": planned}}, "resource_changes": changes}
    if written:
        out = []
        for block, expressions in (config or {}).items():
            pieces = block.split(".")
            entry = {"address": block, "type": pieces[-2], "mode": "data" if pieces[0] == "data" else "managed",
                     "expressions": expressions}
            if block in (loops or {}): entry["for_each_expression"] = loops[block]
            out.append(entry)
        plan["configuration"] = {"root_module": {"resources": out, "module_calls": calls or {}}}
    with tempfile.TemporaryDirectory() as folder:
        (Path(folder) / "plan.json").write_text(json.dumps(plan))
        _, out = run(ARCH, Path(folder), tfshow=str(Path(folder) / "plan.json"))
    return ([f["message"] for _, f in out if TLS in f["message"]],
            [f["message"] for _, f in out.unverified if TLS in f["message"] and "not tied" not in f["message"]])


SHOP = {"bucket": "shop", "policy": UNKNOWN}
TIED = {"bucket": ref(f"{BUCKET}.id", BUCKET), "policy": ref(f"{DOCUMENT}.json", DOCUMENT)}


def documented(*statements, policy=None, unwritten=None, **more):
    """A new bucket with a policy from a document: of the policy itself nothing is known yet."""
    return judge({BUCKET: SHOP, POLICY: {"bucket": UNKNOWN, "policy": UNKNOWN},
                  DOCUMENT: {"statement": list(statements), **more}},
                 {BUCKET: {"bucket": constant("shop")}, POLICY: {**TIED, **({"policy": policy} if policy else {})},
                  DOCUMENT: unwritten or {}, **{f"{DOCUMENT}2": {}}})


class Outcomes(unittest.TestCase):
    def passes(self, found):
        self.assertEqual(found, ([], []))

    def fails(self, found, saying="requests made without TLS"):
        self.assertEqual(len(found[0]), 1, found)
        self.assertIn(saying, found[0][0])

    def untold(self, found):
        self.assertEqual(found[0], [], found)
        self.assertEqual(len(found[1]), 1, found)


class Documents(Outcomes):
    def test_a_document_that_refuses_plain_http(self):
        self.passes(documented(statement()))

    def test_no_policy_at_all(self):
        self.fails(judge({BUCKET: SHOP}, {BUCKET: {}}), saying="no bucket policy")

    def test_statements_that_do_not_refuse_it(self):
        for weak in (statement(effect="Allow"), statement(effect=None), statement(actions=("s3:GetObject",)),
                     statement(who=("arn:aws:iam::1:root",)), statement(variable="aws:SourceVpc"),
                     statement(value="true"), statement(not_actions=["s3:GetObject"]),
                     statement(kind="Service")):
            self.fails(documented(weak))

    def test_a_second_condition_narrows_the_refusal(self):
        narrow = statement()
        narrow["condition"].append({"test": "StringEquals", "variable": "aws:SourceVpc", "values": ["vpc-1"]})
        self.fails(documented(narrow))

    def test_what_the_configuration_does_not_spell_out_is_in_the_plan(self):
        """Locals, variables and dynamic blocks are filled in on the planned document."""
        ordinary = statement(effect=None, actions=("s3:GetObject",), who=("arn:aws:iam::1:root",), condition=[])
        self.passes(documented(ordinary, statement(), unwritten={"statement": [{"actions": constant([])}]}))

    def test_documents_that_cannot_be_read(self):
        self.untold(documented())
        self.untold(documented(statement(effect="Allow"), source_policy_documents=["{}"]))
        self.untold(documented(statement(), override_policy_documents=["{}"]))
        self.untold(documented(statement(), override_json=UNKNOWN))
        self.untold(documented(statement(effect=UNKNOWN)))
        self.untold(documented(statement(actions=UNKNOWN)))
        self.untold(documented(statement(who=UNKNOWN)))
        self.untold(judge({BUCKET: SHOP, POLICY: {"bucket": UNKNOWN, "policy": UNKNOWN},
                           DOCUMENT: {"statement": UNKNOWN}}, {BUCKET: {}, POLICY: TIED, DOCUMENT: {}}))

    def test_a_statement_that_cannot_refuse_may_have_unknown_parts(self):
        self.passes(documented(statement(effect="Allow", who=UNKNOWN), statement()))
        self.fails(documented(statement(effect="Allow", who=UNKNOWN)))

    def test_a_policy_that_is_only_partly_a_document(self):
        for policy in (ref(f"{DOCUMENT}.json", DOCUMENT, f"{BUCKET}.arn", BUCKET),
                       ref("var.extra", f"{DOCUMENT}.json", DOCUMENT),
                       ref("var.strict", f"{DOCUMENT}.json", DOCUMENT, f"{DOCUMENT}2.json", f"{DOCUMENT}2")):
            self.untold(documented(statement(), policy=policy))


class Texts(Outcomes):
    def bucket(self, policy, **more):
        return judge({BUCKET: SHOP, POLICY: {"bucket": "shop", "policy": policy}},
                     {BUCKET: {}, POLICY: {"bucket": constant("shop"), "policy": {}}}, **more)

    def test_known_text(self):
        self.passes(self.bucket(text()))
        self.passes(self.bucket(text(Principal={"AWS": "*"}, Action=["s3:*"])))
        self.fails(self.bucket(text(Effect="Allow")))
        self.fails(self.bucket(text(Resource="arn:aws:s3:::shop")))   # the objects are not covered
        self.fails(self.bucket(text("other")))

    def test_a_state_file_has_no_configuration(self):
        self.passes(self.bucket(text(), written=False))

    def test_jsonencode_with_an_arn_is_not_known_yet(self):
        self.untold(judge({BUCKET: SHOP, POLICY: {"bucket": UNKNOWN, "policy": UNKNOWN}},
                          {BUCKET: {}, POLICY: {"bucket": ref(f"{BUCKET}.id", BUCKET),
                                                "policy": ref(f"{BUCKET}.arn", BUCKET)}}))

    def test_a_policy_written_in_the_bucket(self):
        self.passes(judge({BUCKET: {"bucket": "shop", "policy": text()}}, {BUCKET: {"policy": {}}}))

    def test_the_policy_a_deployed_bucket_reports_is_not_its_own(self):
        """An unwritten `policy` holds whatever is attached now, which the plan may be removing."""
        self.fails(judge({BUCKET: {"bucket": "shop", "policy": text()}}, {BUCKET: {}}), saying="no bucket policy")

    def test_patterns_that_cover_every_object(self):
        for resource in ("*", "arn:aws:s3:::*", "arn:aws:s3:::*/*", "arn:aws:s3:::shop*/*", "arn:aws:s3:::sho*",
                         "arn:*:s3:::shop/*"):
            self.passes(self.bucket(text(Resource=resource)))
        for resource in ("*other", "arn:aws:s3:::shop/public/*", "arn:aws:s3:::shop/?", "arn:aws:s3:::other*"):
            self.fails(self.bucket(text(Resource=resource)))

    def test_action_names_ignore_case(self):
        self.passes(self.bucket(text(Action="S3:*")))

    def test_text_that_is_not_a_policy(self):
        for broken in ({"Condition": [1]}, {"Condition": {"Bool": None}}, {"Condition": "x"}):
            self.untold(self.bucket(text(**broken)))
        self.fails(self.bucket(text(Action=[{}])))


class WhichBucket(Outcomes):
    def test_buckets_and_policies_looped_alike(self):
        buckets = {f'{BUCKET}["{k}"]': {"bucket": k, "policy": UNKNOWN} for k in "ab"}
        policies = {f'{POLICY}["{k}"]': {"bucket": UNKNOWN, "policy": UNKNOWN} for k in "ab"}
        config = {BUCKET: {}, POLICY: {"bucket": ref("each.value.id", "each.value"),
                                       "policy": ref(DOCUMENT, "each.key")}, DOCUMENT: {}}
        document = {DOCUMENT: {"statement": [statement()]}}
        self.passes(judge({**buckets, **policies, **document}, config, {POLICY: ref(BUCKET)}))
        del policies[f'{POLICY}["b"]']
        self.fails(judge({**buckets, **policies, **document}, config, {POLICY: ref(BUCKET)}), saying="no bucket policy")

    def test_a_loop_over_a_map_of_named_buckets(self):
        one, two = "aws_s3_bucket.one", "aws_s3_bucket.two"
        found = judge({one: SHOP, two: SHOP,
                       f'{POLICY}["x"]': {"bucket": UNKNOWN, "policy": UNKNOWN},
                       f'{POLICY}["y"]': {"bucket": UNKNOWN, "policy": UNKNOWN}},
                      {one: {}, two: {}, POLICY: {"bucket": ref("each.value.id", "each.value"),
                                                  "policy": ref("each.value.arn", "each.value")}},
                      {POLICY: ref(one, two)})
        self.assertEqual((len(found[0]), len(found[1])), (0, 2), found)

    def test_a_policy_on_another_bucket_does_not_count(self):
        other = "aws_s3_bucket.other"
        found = judge({BUCKET: SHOP, other: SHOP, POLICY: {"bucket": UNKNOWN, "policy": UNKNOWN},
                       DOCUMENT: {"statement": [statement()]}},
                      {BUCKET: {}, other: {}, POLICY: {**TIED, "bucket": ref(f"{other}.id", other)}, DOCUMENT: {}})
        self.assertEqual((len(found[0]), found[1]), (1, []), found)

    def test_a_policy_whose_bucket_cannot_be_told(self):
        self.untold(judge({BUCKET: SHOP, POLICY: {"bucket": UNKNOWN, "policy": UNKNOWN}},
                          {BUCKET: {}, POLICY: {"bucket": ref("local.name"), "policy": {}}}))


class WhichOfSeveral(Outcomes):
    def test_one_policy_cannot_cover_two_buckets(self):
        one, two = "aws_s3_bucket.one", "aws_s3_bucket.two"
        for bucket in (ref("var.x", f"{two}.id", two, f"{one}.id", one), ref("each.value.id", "each.value")):
            found = judge({one: SHOP, two: SHOP, f'{POLICY}["x"]': {"bucket": UNKNOWN, "policy": UNKNOWN},
                           DOCUMENT: {"statement": [statement()]}},
                          {one: {}, two: {}, POLICY: {**TIED, "bucket": bucket}, DOCUMENT: {}},
                          {POLICY: ref(one, two)})
            self.assertEqual((len(found[0]), len(found[1])), (0, 2), found)

    def test_a_count_on_the_module_call_is_not_the_policy_s_own(self):
        """module "p" { count = 2, bucket = aws_s3_bucket.b[count.index].id }, its policy made with count = 1."""
        passed = ref(BUCKET, "count.index")
        call = {"expressions": {"bucket": passed}, "count_expression": constant(2),
                "module": {"variables": {"bucket": {}}, "resources": [
                    {"address": "aws_s3_bucket_policy.p", "mode": "managed", "type": "aws_s3_bucket_policy",
                     "expressions": {"bucket": ref("var.bucket"), "policy": {}}, "count_expression": constant(1)}]}}
        resources = {f"{BUCKET}[{i}]": {"bucket": f"shop{i}", "policy": UNKNOWN} for i in (0, 1)}
        resources.update({f"module.p[{i}].{POLICY}[0]": {"bucket": UNKNOWN, "policy": UNKNOWN} for i in (0, 1)})
        found = judge(resources, {BUCKET: {}}, calls={"p": call})
        self.assertEqual(found[0], [], found)
        self.assertEqual(len(found[1]), 2, found)


class NotFailedOrPassedByGuess(Outcomes):
    def loop(self, **effects):
        """One policy block over two named buckets, each instance with its own document."""
        one, two = "aws_s3_bucket.one", "aws_s3_bucket.two"
        resources = {one: SHOP, two: SHOP}
        for key, effect in effects.items():
            resources[f'{POLICY}["{key}"]'] = {"bucket": UNKNOWN, "policy": UNKNOWN}
            resources[f'{DOCUMENT}["{key}"]'] = {"statement": [statement(effect=effect)]}
        return judge(resources, {one: {}, two: {}, DOCUMENT: {},
                                 POLICY: {"bucket": ref("each.value.id", "each.value"),
                                          "policy": ref(DOCUMENT, "each.key")}}, {POLICY: ref(one, two)})

    def test_a_loop_over_named_buckets_counts_only_when_every_instance_agrees(self):
        self.passes(self.loop(one="Deny", two="Deny"))
        for effects in ({"one": "Deny", "two": "Allow"}, {"one": "Allow", "two": "Deny"}):
            found = self.loop(**effects)
            self.assertEqual((len(found[0]), len(found[1])), (0, 2), found)

    def test_statements_added_from_the_loop_s_value_are_not_in_the_document(self):
        self.untold(documented(statement(effect="Allow"),
                               policy=ref(f"{DOCUMENT}.json", DOCUMENT, "each.value.s", "each.value")))

    def test_a_module_s_count_beside_the_policy_s_own(self):
        """module "p" { count = 2, buckets = [aws_s3_bucket.b[count.index].id] } and var.buckets[count.index]."""
        call = {"expressions": {"buckets": ref(BUCKET, "count.index")}, "count_expression": constant(2),
                "module": {"variables": {"buckets": {}}, "resources": [
                    {"address": "aws_s3_bucket_policy.p", "mode": "managed", "type": "aws_s3_bucket_policy",
                     "expressions": {"bucket": ref("var.buckets", "count.index"), "policy": {}},
                     "count_expression": ref("var.buckets")}]}}
        resources = {f"{BUCKET}[{i}]": {"bucket": f"shop{i}", "policy": UNKNOWN} for i in (0, 1)}
        resources.update({f"module.p[{i}].{POLICY}[0]": {"bucket": UNKNOWN, "policy": UNKNOWN} for i in (0, 1)})
        found = judge(resources, {BUCKET: {}}, calls={"p": call})
        self.assertEqual((found[0], len(found[1])), ([], 2), found)


class Kafka(Outcomes):
    def cluster(self, client_broker):
        block = [{"encryption_in_transit": [{"client_broker": client_broker}]}] if client_broker else []
        return judge({"aws_msk_cluster.k": {"encryption_info": block}}, {"aws_msk_cluster.k": {}})

    def test_clients_must_use_tls(self):
        self.passes(self.cluster("TLS"))
        self.passes(self.cluster(None))
        self.fails(self.cluster("TLS_PLAINTEXT"), saying="TLS_PLAINTEXT")
        self.fails(self.cluster("PLAINTEXT"), saying="PLAINTEXT")


if __name__ == "__main__":
    unittest.main()
