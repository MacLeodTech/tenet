#!/usr/bin/env python3
"""Grants written on the resource, inside another resource, or in other forms. Each is rewritten as one of the grants
the comparison already reads: who is given the access in `role`, `member` or `principal_id`, what to in the rest.

A grant written inside a resource gets a block of its own, named after it with "~" and what it is."""
import json, re

from access import (BY_INSTANCE, GRANTS, IDENTITIES, INDEX, KEYS, PASSED, agrees, block_named, every_reference, fits,
                    key_of, module_keys, picked, unindexed)
from exposure import modules

# A policy kept beside a resource: the argument that names the resource.
RESOURCE_POLICY = {"aws_s3_bucket_policy": "bucket", "aws_sqs_queue_policy": "queue_url", "aws_sns_topic_policy": "arn"}
OWN_POLICY = ("aws_s3_bucket", "aws_sqs_queue", "aws_sns_topic")
# A grant in other words: (the grant it is, the arguments naming who, what they are called there).
RENAMED = {
    "azurerm_key_vault_access_policy": ("azurerm_role_assignment", ("object_id",), "principal_id"),
    "azurerm_redis_cache_access_policy_assignment": ("azurerm_role_assignment", ("object_id",), "principal_id"),
    "azurerm_managed_redis_access_policy_assignment": ("azurerm_role_assignment", ("object_id",), "principal_id"),
    "google_bigquery_dataset_access": ("google_bigquery_dataset_iam_member", ("user_by_email", "iam_member"), "member"),
}
# Arguments of a renamed grant that name nothing it is given to.
UNUSED = ("tenant_id", "application_id", "access_policy_name")
GOOGLE_POLICY = re.compile(r"(google_\w+)_iam_policy$")
WRITTEN_IN = re.compile(r"~(?:inline|text|managed|policy|access|binding|source)\d*")


def plain(text):
    """An address or a note without the marks that name a grant written inside a resource."""
    return WRITTEN_IN.sub("", text)


def refs(expression):
    return list(dict.fromkeys(every_reference(expression)))


def listed(value):
    return value if isinstance(value, list) else []


class Forms:
    def __init__(self, plan, configuration, inventory):
        self.configuration, self.inventory = dict(configuration), dict(inventory)
        self.raw = {prefix + r["address"]: r for prefix, module in
                    modules((plan.get("configuration") or {}).get("root_module") or {})
                    for r in module.get("resources", [])}
        self.planned, self.unclear = {}, set()
        self.created = {c.get("address") for c in plan.get("resource_changes") or []
                        if "create" in (c.get("change") or {}).get("actions", [])}
        for address, r in inventory.items():
            if r["mode"] == "managed": self.planned.setdefault(unindexed(address), []).append(address)

    def loops(self, block):
        """What a resource loops over. Kept apart: it says nothing about what a grant inside it reaches."""
        return {f"[{name[1:-1]}]": some for name, some in self.configuration[block][2].items() if name.startswith("(")}

    def standalone(self, block, named):
        """A grant that is its own resource is given what it loops over only where an argument takes it from there."""
        # each.key and count.index beside a resource only pick an instance of it.
        taken = any(any(r.startswith("each.value") for r in some) or some and all(r.startswith(BY_INSTANCE) for r in some)
                    for name, some in named.items()
                    if name not in ("role", "member", "members", "principal_id") and not name.startswith("("))
        loops = self.loops(block)
        if taken: loops = {f"({name[1:-1]})": some for name, some in loops.items()}
        return {**{n: some for n, some in named.items() if not n.startswith("(")}, **loops}

    def grant(self, block, mark, kind, named, values):
        """A block of its own for a grant written inside `block`, with an instance per instance of it."""
        prefix = self.configuration[block][0]
        name = f"{block}~{mark}"
        self.configuration[name] = (prefix, kind, named)
        for address in self.planned[block]:
            key = key_of(address)
            stem = re.sub(INDEX + "$", "", address)
            inside = f"{stem}~{mark}" + ("" if key is None else f"[{json.dumps(key)}]")
            held = values(address)
            self.inventory[inside] = {"address": inside, "type": kind, "mode": "managed", "values": held}

    def itself(self, block):
        """(the reference a block's own grant names it by, what picks the instance)."""
        prefix = self.configuration[block][0]
        first = self.planned[block][0]
        each = [] if key_of(first) is None else ["count.index" if isinstance(key_of(first), int) else "each.key"]
        return [block[len(prefix):], *each]

    def principals(self, block, expression):
        """Who a resource policy names: from the Allow statements of its documents, else every reference in it."""
        prefix, out = self.configuration[block][0], []
        for ref in refs(expression):
            if not ref.startswith("data.aws_iam_policy_document."):
                out.append(ref)
                continue
            document = self.raw.get(block_named(prefix, ref))
            if not document or not ref.endswith((".json", ".minified_json")): continue
            for statement in listed((document.get("expressions") or {}).get("statement")):
                if (statement.get("effect") or {}).get("constant_value") == "Deny": continue
                named = [r for p in listed(statement.get("principals")) for r in refs(p.get("identifiers"))]
                # An each. there is the document's, which says nothing about this resource's instances.
                if any(r.startswith(BY_INSTANCE) for r in named): self.unclear.add(block)
                else: out += named
        return out

    def names_someone(self, block, who):
        """Whether a resource policy may name a role. One that refuses plain HTTP to everyone names none, and listing
        it as a grant not traced would say nothing."""
        prefix = self.configuration[block][0]
        indirect = ("var.", "module.", "local.")

        def may(ref):
            target = block_named(prefix, ref)
            return ref.startswith(indirect) or target in self.configuration \
                and bool(IDENTITIES.search(self.configuration[target][1]))

        looped = any(may(r) for some in self.loops(block).values() for r in some)
        return any(looped if r.startswith(BY_INSTANCE) else may(r) for r in who)

    def role(self, block, expressions):
        inline = listed(expressions.get("inline_policy"))
        for i, policy in enumerate(inline):
            self.grant(block, f"inline{i}", "aws_iam_role_policy",
                       {"role": self.itself(block), "policy": refs(policy.get("policy")), **self.loops(block)},
                       lambda a: {})
        # What the known texts allow on everything. All belong to this role, whichever block wrote each.
        # A role that exists and writes no block plans what its state holds, policies attached separately too.
        written = {a: listed(self.inventory[a]["values"].get("inline_policy")) if inline or a in self.created else []
                   for a in self.planned[block]}
        texts = {a: [p["policy"] for p in held if p.get("policy")] for a, held in written.items()}
        for i in range(max(map(len, texts.values()), default=0)):
            self.grant(block, f"text{i}", "aws_iam_role_policy", {"role": self.itself(block), **self.loops(block)},
                       lambda a, i=i: {"policy": texts[a][i]} if i < len(texts[a]) else {})
        # More entries than blocks: some are written by a dynamic block, which a plan's configuration leaves out.
        if any(len([p for p in held if p.get("name") or p.get("policy")]) > len(inline) for held in written.values()):
            self.unclear.add(block)
        managed = expressions.get("managed_policy_arns")
        if managed is None: return
        known = {a: [arn for arn in listed(self.inventory[a]["values"].get("managed_policy_arns"))
                     if isinstance(arn, str) and ":iam::aws:policy/" in arn] for a in self.planned[block]}
        for i in range(max(map(len, known.values()), default=0)):
            self.grant(block, f"managed{i}", "aws_iam_role_policy_attachment",
                       {"role": self.itself(block), "policy_arn": [], **self.loops(block)},
                       lambda a, i=i: {"policy_arn": known[a][i]} if i < len(known[a]) else {})
        if refs(managed):
            self.grant(block, "managed", "aws_iam_role_policy_attachment",
                       {"role": self.itself(block), "policy_arn": refs(managed), **self.loops(block)}, lambda a: {})

    def written_in(self, block, argument, kind, principal, renamed, mark, grant_kind, expressions):
        """Blocks such as access_policy { } written inside a resource."""
        held = expressions.get(argument)
        # Given as a value (argument = [...]), a plan does not say which reference is the one let in.
        if held and not isinstance(held, list) and refs(held): self.unclear.add(block)
        for i, one in enumerate(listed(held)):
            who = [r for name in principal for r in refs(one.get(name))]
            if who:
                self.grant(block, f"{mark}{i}", grant_kind,
                           {renamed: who, "itself": self.itself(block), **self.loops(block)}, lambda a: {})

    def google_policy(self, block, kind, expressions):
        prefix = self.configuration[block][0]
        base = GOOGLE_POLICY.match(kind)[1]
        others = self.standalone(block, {n: some for n, some in self.configuration[block][2].items() if n != "policy_data"})
        documents = [block_named(prefix, r) for r in refs(expressions.get("policy_data"))
                     if r.startswith("data.google_iam_policy.") and r.endswith(".policy_data")]
        if not documents:
            self.unclear.add(block)
            return
        if any(not (self.raw.get(d, {}).get("expressions") or {}).get("binding") for d in documents):
            self.unclear.add(block)
        bindings = [b for d in dict.fromkeys(documents)
                    for b in listed((self.raw.get(d, {}).get("expressions") or {}).get("binding"))]
        for i, binding in enumerate(bindings):
            members = refs(binding.get("members"))
            role = (binding.get("role") or {}).get("constant_value")
            if any(r.startswith(BY_INSTANCE) for r in members):
                self.unclear.add(block)
                continue
            if not members: continue

            def values(address, role=role):
                return {"role": role, "project": self.inventory[address]["values"].get("project")}

            self.grant(block, f"binding{i}", f"{base}_iam_binding", {"members": members, **others}, values)

    def permission(self, block, expressions):
        """A role may invoke the function like any grant; a source that is a part is matched in invocations()."""
        prefix, _, named = self.configuration[block]
        function, source = refs(expressions.get("function_name")), refs(expressions.get("source_arn"))
        principal = refs(expressions.get("principal"))
        if source:
            self.grant(block, "source", "aws_lambda_permission_source",
                       {"source_arn": source, "function_name": function, **self.loops(block)}, lambda a: {})
        if principal:
            self.configuration[block] = (prefix, "aws_iam_role_policy",
                                         self.standalone(block, {"role": principal, "function_name": function}))
            self.strip(block)

    def drop(self, block, *arguments):
        """A grant read out of a resource says who reaches it. It does not make the resource run as them."""
        prefix, kind, named = self.configuration[block]
        self.configuration[block] = (prefix, kind, {n: some for n, some in named.items() if n not in arguments})

    def strip(self, block):
        """A rewritten grant's own values (a bucket policy's text) are not a policy its principals hold."""
        for address in self.planned[block]:
            self.inventory[address] = {**self.inventory[address], "values": {}}

    def unread(self):
        """Grants and policies on a document whose statements the configuration does not all hold: a dynamic block
        is left out of it, and a document made of others says nothing about theirs."""
        for block, (prefix, kind, named) in self.configuration.items():
            if block not in self.planned: continue
            expressions = self.raw.get(block, {}).get("expressions") or {}
            if GRANTS.search(kind) or kind in RESOURCE_POLICY or kind == "aws_iam_policy":
                used = [r for some in named.values() for r in some]
            # Written inside a resource. Not a trust policy, which grants nothing this reads.
            elif kind == "aws_iam_role":
                used = [r for p in listed(expressions.get("inline_policy")) for r in refs(p.get("policy"))]
            elif kind in OWN_POLICY: used = refs(expressions.get("policy"))
            else: continue
            for ref in used:
                if not ref.startswith("data.aws_iam_policy_document."): continue
                document = self.raw.get(block_named(prefix, ref))
                if not document: continue
                written = document.get("expressions") or {}
                if not written.get("statement") or "source_policy_documents" in written \
                        or "override_policy_documents" in written:
                    self.unclear.add(block)

    def expand(self):
        self.unread()
        for block, (prefix, kind, named) in list(self.configuration.items()):
            if block not in self.planned: continue
            expressions = self.raw.get(block, {}).get("expressions") or {}
            if kind in RESOURCE_POLICY:
                if not self.names_someone(block, self.principals(block, expressions.get("policy"))): continue
                target = RESOURCE_POLICY[kind]
                self.configuration[block] = (prefix, "aws_iam_role_policy", self.standalone(block, {
                    "role": self.principals(block, expressions.get("policy")), target: refs(expressions.get(target))}))
                self.strip(block)
            elif kind in OWN_POLICY and refs(expressions.get("policy")):
                who = self.principals(block, expressions.get("policy"))
                if self.names_someone(block, who):
                    self.grant(block, "policy", "aws_iam_role_policy",
                               {"role": who, "itself": self.itself(block), **self.loops(block)}, lambda a: {})
                self.drop(block, "policy")
            elif kind == "aws_iam_role":
                self.role(block, expressions)
                self.drop(block, "inline_policy", "managed_policy_arns")
            elif kind == "aws_lambda_permission":
                self.permission(block, expressions)
            elif kind in RENAMED:
                new, principal, renamed = RENAMED[kind]
                others = {n: some for n, some in named.items() if n not in (*principal, *UNUSED)}
                self.configuration[block] = (prefix, new, self.standalone(
                    block, {renamed: [r for n in principal for r in named.get(n, [])], **others}))
                self.strip(block)
            elif kind == "azurerm_key_vault":
                self.written_in(block, "access_policy", kind, ("object_id",), "principal_id", "access",
                                "azurerm_role_assignment", expressions)
                self.drop(block, "access_policy")
            elif kind == "google_bigquery_dataset":
                self.written_in(block, "access", kind, ("user_by_email", "iam_member"), "member", "access",
                                "google_bigquery_dataset_iam_member", expressions)
                self.drop(block, "access")
            elif GOOGLE_POLICY.match(kind):
                self.google_policy(block, kind, expressions)
        return self.configuration, self.inventory


def end(permission, prefix, written, planned):
    """(the one instance an argument of a permission means or None, whether it means something that cannot be told)."""
    found, targets = [], list(dict.fromkeys(block_named(prefix, r) for r in written))
    for target in targets:
        if target not in planned: continue
        some = [a for a in planned[target] if agrees(permission, a)]
        followed = [r for r in written if r.startswith("@") and block_named(prefix, r) == target]
        if followed: some = [a for a in some if any(fits(permission, a, r) for r in followed)]
        keys = picked(written, target)
        if keys: some = [a for a in some if key_of(a) in keys]
        elif any(r in ("each.key", "count.index") for r in written):
            some = [a for a in some if key_of(a) in (None, key_of(permission))]
        elif any(r in ("@each.key", "@count.index") for r in written):
            some = [a for a in some if key_of(a) is None or key_of(a) in module_keys(permission)]
        found += some
    by_data = any(r.startswith(("each.value", "@each.value")) for r in written)
    if len(found) == 1 and not (by_data and len(planned[unindexed(found[0])]) > 1): return found[0], False
    named = any(t in planned for t in targets) or any(r.startswith((*BY_INSTANCE, *PASSED, "var.", "local.", "module."))
                                                     for r in written)
    return None, named


def invocations(configuration, inventory, holders):
    """([(source address, function address, permission block)], permissions whose ends cannot be told) for Lambda
    permissions whose source_arn names a part."""
    planned, paths, unclear = {}, [], set()
    for address, r in inventory.items():
        if r["mode"] == "managed": planned.setdefault(unindexed(address), []).append(address)
    for block, (prefix, kind, named) in configuration.items():
        if kind != "aws_lambda_permission_source": continue
        for permission in planned.get(block, []):
            ends = [end(permission, prefix, named.get(name, []), planned) for name in ("source_arn", "function_name")]
            if any(lost for _, lost in ends): unclear.add(permission)
            source, function = ends[0][0], ends[1][0]
            if source in holders and function in holders and source != function:
                paths.append((source, function, unindexed(permission)))
    return paths, sorted(unclear)
