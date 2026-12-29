#!/usr/bin/env python3
"""SEC-TLS-01 on S3: whether a policy on a bucket refuses requests made without TLS.

A policy built from the bucket's ARN is unknown until the bucket exists. A policy document is then listed in the plan
with everything but the ARNs filled in; text made with jsonencode is not."""
import json, re

from access import BY_INSTANCE, arguments, agrees, block_named, block_of, every_reference, key_of, picked, traced, unindexed
from exposure import modules, unknown_in
from tied import referred

DOCUMENT = "data.aws_iam_policy_document."
# What can stand beside a document and only choose its instance. `each.value.x` could bring statements.
PICKS = ("each.key", "each.value", "count.index")
NEGATED = ("NotAction", "NotPrincipal", "NotResource", "not_actions", "not_principals", "not_resources")


def listed(value):
    return value if isinstance(value, list) else [] if value is None else [value]


def refusal(effect, actions, who, conditions, resources, bucket):
    """Whether one statement refuses everyone every S3 action on the objects when TLS is not used."""
    if effect != "Deny" or not {"*", "s3:*"} & {str(a).lower() for a in actions} or "*" not in who: return False
    # A second condition would leave some requests without TLS let through.
    if len(conditions) != 1: return False
    test, variable, values = conditions[0]
    if test not in ("Bool", "BoolIfExists") or str(variable).lower() != "aws:securetransport": return False
    if [str(v).lower() for v in values] != ["false"]: return False
    if resources is None: return True   # references, which a document's arguments do not spell out
    return any(isinstance(r, str) and covers(r, bucket) for r in resources)


def covers(pattern, bucket):
    """Whether a resource pattern takes in every object of the bucket: of one with an unknown name, only a pattern
    for any bucket does."""
    pattern = re.sub(r"^arn:[^:]*:", "arn:aws:", pattern)
    wanted = "".join(".*" if c == "*" else "." if c == "?" else re.escape(c) for c in pattern)
    # A short object name and a long one, so a pattern of a fixed length does not pass.
    return all(re.fullmatch(wanted, f"arn:aws:s3:::{bucket or chr(1)}/{chr(0) * length}") for length in (1, 100))


def text_refuses(text, bucket):
    """True or False for a policy's text; None when it is not a policy that can be read."""
    try: statements = listed(json.loads(text)["Statement"])
    except (ValueError, KeyError, TypeError): return None
    try:
        for one in statements:
            if not isinstance(one, dict) or any(name in one for name in NEGATED): continue
            who = one.get("Principal")
            who = listed(who.get("AWS")) if isinstance(who, dict) else listed(who)
            conditions = [(test, variable, listed(values)) for test, pairs in (one.get("Condition") or {}).items()
                          for variable, values in pairs.items()]
            if refusal(one.get("Effect"), listed(one.get("Action")), who, conditions, listed(one.get("Resource")),
                       bucket):
                return True
    except (AttributeError, TypeError): return None   # not shaped as a policy
    return False


def statement_refuses(one, mask, bucket):
    if mask is True: return None
    if any(unknown_in(mask.get(name)) for name in ("effect", "actions", "principals", "condition", *NEGATED)):
        # An Allow refuses nothing, whatever else it says.
        return False if one.get("effect") == "Allow" and not unknown_in(mask.get("effect")) else None
    if any(one.get(name) for name in NEGATED): return False
    who = [w for p in listed(one.get("principals")) if p.get("type") in ("*", "AWS")
           for w in listed(p.get("identifiers"))]
    conditions = [(c.get("test"), c.get("variable"), listed(c.get("values"))) for c in listed(one.get("condition"))]
    # The bucket's own ARN is not known before it exists, so what an unknown resource covers is taken on trust.
    resources = None if unknown_in(mask.get("resources")) else listed(one.get("resources"))
    return refusal(one.get("effect") or "Allow", listed(one.get("actions")), who, conditions, resources, bucket)


def document_refuses(values, mask, bucket):
    """The same for a policy document as the plan lists it."""
    given = lambda name: bool(values.get(name)) or unknown_in(mask.get(name))
    # An override can replace a statement written here.
    if given("override_json") or given("override_policy_documents"): return None
    statements, masks = values.get("statement"), mask.get("statement") or []
    if masks is True or not statements: return None
    results = [statement_refuses(one, masks[i] if i < len(masks) else {}, bucket) for i, one in enumerate(statements)]
    if True in results: return True
    # Other documents bring statements of their own.
    return None if None in results or given("source_json") or given("source_policy_documents") else False


def planned_documents(module):
    """{address: values} of the policy documents a plan lists because they are read at apply."""
    found = {r["address"]: r.get("values") or {} for r in module.get("resources", [])
             if r.get("mode") == "data" and r.get("type") == "aws_iam_policy_document"}
    for child in module.get("child_modules", []): found.update(planned_documents(child))
    return found


class Buckets:
    def __init__(self, managed, plan, unknown, written):
        self.unknown, self.written = unknown, written
        self.documents = planned_documents((plan.get("planned_values") or {}).get("root_module") or {})
        root = (plan.get("configuration") or {}).get("root_module") or {}
        self.raw = {prefix + r["address"]: r.get("expressions") or {}
                    for prefix, module in modules(root) for r in module.get("resources", [])}
        self.configuration = traced(plan, arguments(plan, data=("aws_iam_policy_document",)))[0] if root else {}
        self.managed = managed
        self.buckets = {r["address"]: r for r in managed if r["type"] == "aws_s3_bucket"}
        # For each bucket, what its policies do: True, False or None where it cannot be told.
        self.found, self.loose = {}, False
        for r in managed:
            if r["type"] != "aws_s3_bucket_policy": continue
            targets = self.targets(r)
            if targets is None: self.loose = True
            for address in targets or []:
                name = (self.buckets[address].get("values") or {}).get("bucket")
                # With several buckets, which one this instance is on is not known: the whole loop has to agree.
                loop = [r] if len(targets) == 1 else [p for p in managed if p["type"] == r["type"]
                                                      and block_of(p["address"]) == block_of(r["address"])]
                results = {self.refuses(p, name) for p in loop}
                self.found.setdefault(address, []).append(results.pop() if len(results) == 1 else None)

    def targets(self, policy):
        """The buckets in the plan this policy is on, or None when which cannot be told."""
        name = (policy.get("values") or {}).get("bucket")
        if isinstance(name, str):
            return [a for a, b in self.buckets.items() if (b.get("values") or {}).get("bucket") == name]
        address = policy["address"]
        found = referred(self.configuration, self.buckets, address, "bucket", ("aws_s3_bucket",))
        if found is None: return None
        # A loop that names several buckets puts each instance on one of them. With fewer instances than
        # buckets, some are left out, and which cannot be told.
        instances = sum(r["type"] == "aws_s3_bucket_policy" and block_of(r["address"]) == block_of(address)
                        for r in self.managed)
        return found if found and len(found) <= instances else None

    def refuses(self, policy, bucket):
        """What the policy of one resource does, from its text if known, else from the documents it is made of."""
        address = policy["address"]
        text = (policy.get("values") or {}).get("policy")
        if isinstance(text, str) and text and (self.unknown.get(address) or {}).get("policy") is not True:
            return text_refuses(text, bucket)
        block = unindexed(address)
        prefix = self.configuration.get(block, ("",))[0]
        used = list(every_reference(self.raw.get(block, {}).get("policy")))
        documents = {block_named(prefix, r) for r in used if r.startswith(DOCUMENT)}
        # Only a policy that is one document and nothing else can be judged by it.
        if len(documents) != 1 or any(not r.startswith(DOCUMENT) and r not in PICKS for r in used): return None
        document = documents.pop()
        some = [a for a in self.documents if unindexed(a) == unindexed(document) and agrees(address, a)]
        keys = picked(used, document[len(prefix):] if prefix else document)
        if keys: some = [a for a in some if key_of(a) in keys]
        elif len(some) > 1 and any(r.startswith(BY_INSTANCE) for r in used):
            some = [a for a in some if key_of(a) == key_of(address)]
        results = {document_refuses(self.documents[a], self.unknown.get(a) or {}, bucket) for a in some}
        return results.pop() if len(results) == 1 else None

    def judge(self, bucket):
        """(faults, notes) for one bucket."""
        address = bucket["address"]
        results = list(self.found.get(address, []))
        values, block = bucket.get("values") or {}, unindexed(address)
        # Unwritten, `policy` reports whatever is attached to a deployed bucket, which this plan may be removing.
        if not self.configuration or "policy" in self.written.get(block, set()):
            if values.get("policy") or (self.unknown.get(address) or {}).get("policy") is True:
                results.append(self.refuses(bucket, values.get("bucket")))
        if True in results: return [], []
        if None in results or self.loose:
            return [], ["whether a bucket policy refuses requests made without TLS cannot be told from the plan"]
        if results: return ["its bucket policy does not refuse requests made without TLS"], []
        return ["no bucket policy refuses requests made without TLS"], []
