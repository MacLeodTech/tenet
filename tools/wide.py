#!/usr/bin/env python3
"""Grants that name no one resource: "*", a resource group, a subscription, a project. Each is turned into the kinds
of resource it reaches. Only what moves data or invokes something counts. What a table here does not know is named,
never guessed."""
import json, re
from fnmatch import fnmatchcase

from access import (PASSED, agrees, block_named, every_reference, fits, in_module, key_of, module_keys, picked,
                    unindexed)
from exposure import modules
from follow import Modules, most_specific

# AWS: the actions that move data, by service, and the types they reach.
ACTIONS = {
    "s3": (("GetObject", "GetObjectVersion", "PutObject", "DeleteObject", "DeleteObjectVersion", "ListBucket"),
           ("aws_s3_bucket",)),
    "dynamodb": (("GetItem", "PutItem", "UpdateItem", "DeleteItem", "Query", "Scan", "BatchGetItem",
                  "BatchWriteItem", "PartiQLSelect", "PartiQLInsert", "PartiQLUpdate", "PartiQLDelete", "GetRecords"),
                 ("aws_dynamodb_table",)),
    "lambda": (("InvokeFunction", "InvokeFunctionUrl", "InvokeAsync"), ("aws_lambda_function",)),
    "sqs": (("SendMessage", "ReceiveMessage", "DeleteMessage"), ("aws_sqs_queue",)),
    "sns": (("Publish", "Subscribe"), ("aws_sns_topic",)),
    "kinesis": (("PutRecord", "PutRecords", "GetRecords"), ("aws_kinesis_stream",)),
    "firehose": (("PutRecord", "PutRecordBatch"), ("aws_kinesis_firehose_delivery_stream",)),
    "kafka-cluster": (("Connect", "ReadData", "WriteData"), ("aws_msk_cluster", "aws_msk_serverless_cluster")),
    "events": (("PutEvents",), ("aws_cloudwatch_event_bus",)),
    "states": (("StartExecution", "StartSyncExecution"), ("aws_sfn_state_machine",)),
    "secretsmanager": (("GetSecretValue", "PutSecretValue"), ("aws_secretsmanager_secret",)),
    "elasticache": (("Connect",), ("aws_elasticache_*",)),
    "rds-data": (("ExecuteStatement", "BatchExecuteStatement"), ("aws_rds_cluster",)),
    "rds-db": (("connect",), ("aws_db_instance", "aws_rds_cluster")),
    "es": (("ESHttpGet", "ESHttpPost", "ESHttpPut"), ("aws_opensearch_domain",)),
    "neptune-db": (("connect", "ReadDataViaQuery"), ("aws_neptune_cluster",)),
    "redshift": (("GetClusterCredentials",), ("aws_redshift_cluster",)),
    "redshift-data": (("ExecuteStatement",), ("aws_redshift_cluster", "aws_redshiftserverless_workgroup")),
}
# Services that move none of a part's data, so their actions are passed over without a word.
HARMLESS = {"application-autoscaling", "autoscaling", "cloudformation", "cloudtrail", "cloudwatch", "ec2",
            "ec2messages", "ecr", "ecs", "eks", "elasticloadbalancing", "iam", "kms", "logs", "servicediscovery", "ssm",
            "ssmmessages", "sts", "tag", "xray"}
# Where the service in an ARN is not the one its actions are written under.
ARN_SERVICES = {"rds": ("rds-data",), "redshift": ("redshift", "redshift-data"), "kafka": ("kafka-cluster",)}
AWS_ALL = tuple(dict.fromkeys(t for _, types in ACTIONS.values() for t in types))
# AWS managed policies, by name. An empty tuple reaches no part.
MANAGED = {
    "AdministratorAccess": AWS_ALL, "PowerUserAccess": AWS_ALL,
    "ReadOnlyAccess": ("aws_s3_bucket", "aws_dynamodb_table"),
    "AmazonS3FullAccess": ("aws_s3_bucket",), "AmazonS3ReadOnlyAccess": ("aws_s3_bucket",),
    "AmazonDynamoDBFullAccess": ("aws_dynamodb_table",), "AmazonDynamoDBReadOnlyAccess": ("aws_dynamodb_table",),
    "AWSLambda_FullAccess": ("aws_lambda_function",), "AWSLambdaRole": ("aws_lambda_function",),
    "AmazonRDSDataFullAccess": ("aws_rds_cluster",), "AmazonSQSFullAccess": ("aws_sqs_queue",),
    "AmazonSNSFullAccess": ("aws_sns_topic",), "AmazonKinesisFullAccess": ("aws_kinesis_stream",),
    "SecretsManagerReadWrite": ("aws_secretsmanager_secret",),
    "AWSLambdaBasicExecutionRole": (), "AWSLambdaVPCAccessExecutionRole": (), "AWSXRayDaemonWriteAccess": (),
    "AmazonECSTaskExecutionRolePolicy": (), "AmazonSSMManagedInstanceCore": (), "CloudWatchAgentServerPolicy": (),
    "AmazonEC2ContainerRegistryReadOnly": (),
}
# Owner, Contributor, owner and editor: every kind of their own cloud that holds or serves data.
AZURE_ALL = ("azurerm_storage_account", "azurerm_mssql_*", "azurerm_postgresql_*", "azurerm_mysql_*",
             "azurerm_cosmosdb_*", "azurerm_redis_*", "azurerm_managed_redis", "azurerm_key_vault",
             "azurerm_servicebus_*", "azurerm_eventhub*", "azurerm_*_web_app", "azurerm_*_function_app",
             "azurerm_app_service", "azurerm_container_app*", "azurerm_*_virtual_machine", "azurerm_kubernetes_cluster")
GOOGLE_ALL = ("google_storage_bucket", "google_sql_database_instance", "google_alloydb_instance",
              "google_spanner_database", "google_bigquery_dataset", "google_bigtable_instance",
              "google_firestore_database", "google_redis_*", "google_pubsub_*", "google_secret_manager_secret",
              "google_cloud_run_*", "google_cloudfunctions*", "google_compute_instance", "google_container_cluster")
# Azure built-in roles. The first pattern that matches counts.
AZURE = (
    (r"Owner|Contributor", AZURE_ALL),
    (r"Storage Blob Delegator", ()),
    (r"Storage (Blob|Queue|Table|File) .*|Storage Account (Contributor|Key Operator Service Role)|Reader and Data Access",
     ("azurerm_storage_account",)),
    (r"SQL (DB|Server) Contributor", ("azurerm_mssql_*",)),
    (r"Cosmos DB Operator|DocumentDB Account Contributor", ("azurerm_cosmosdb_*",)),
    (r"Redis Cache Contributor", ("azurerm_redis_*", "azurerm_managed_redis")),
    (r"Website Contributor|Web Plan Contributor", ("azurerm_*_web_app", "azurerm_*_function_app", "azurerm_app_service")),
    (r"Virtual Machine Contributor", ("azurerm_*_virtual_machine",)),
    (r"Azure Kubernetes Service .*", ("azurerm_kubernetes_cluster",)),
    (r"Key Vault (Administrator|Secrets (User|Officer)|Crypto .*|Certificates? .*)", ("azurerm_key_vault",)),
    (r"Azure Service Bus Data .*", ("azurerm_servicebus_*",)),
    (r"Azure Event Hubs Data .*", ("azurerm_eventhub*",)),
    (r"Reader|AcrPull|AcrPush|Monitoring .*|Log Analytics .*|Key Vault .*|Network Contributor|DNS Zone Contributor", ()),
)
GOOGLE = (
    (r"owner|editor", GOOGLE_ALL),
    (r"storage\.(admin|objectAdmin|objectViewer|objectCreator|objectUser)", ("google_storage_bucket",)),
    (r"cloudsql\.(admin|editor|client|instanceUser)", ("google_sql_database_instance",)),
    (r"alloydb\.(admin|client|databaseUser)", ("google_alloydb_instance",)),
    (r"spanner\.(admin|databaseAdmin|databaseUser|databaseReader)", ("google_spanner_database",)),
    (r"bigquery\.(admin|dataOwner|dataEditor|dataViewer)", ("google_bigquery_dataset",)),
    (r"bigtable\.(admin|user|reader)", ("google_bigtable_instance",)),
    (r"datastore\.(owner|user|viewer)", ("google_firestore_database",)),
    (r"redis\.(admin|editor)", ("google_redis_*",)),
    (r"pubsub\.(admin|editor|publisher|subscriber)", ("google_pubsub_*",)),
    (r"secretmanager\.(admin|secretAccessor|secretVersionAdder|secretVersionManager)",
     ("google_secret_manager_secret",)),
    (r"run\.(admin|developer|invoker|servicesInvoker)", ("google_cloud_run_*",)),
    (r"cloudfunctions\.(admin|developer|invoker)", ("google_cloudfunctions*",)),
    (r"viewer|logging\..*|monitoring\..*|cloudtrace\..*|cloudprofiler\..*|errorreporting\..*|artifactregistry\..*"
     r"|secretmanager\..*|pubsub\..*|iam\.serviceAccount.*", ()),
)
GOOGLE_WIDE = re.compile(r"google_(project|folder)_iam_(member|binding)$")
WIDE_ARN = re.compile(r"arn:aws[\w-]*:[\w-]+:[^:]*:[^:]*:(\*|table/\*|function:\*|db:\*|cluster:\*|cluster/\*|dbuser:\*/\*"
                      r"|domain/\*|secret:\*|stream/\*|deliverystream/\*|stateMachine:\*|event-bus/\*|replicationgroup:\*)")
SCOPE = re.compile(r"/subscriptions/[^/]+(?:/resourceGroups/([^/]+))?/?")
SUBSCRIPTION = re.compile(r"data\.azurerm_(subscription|client_config)\.")
RESOURCE_GROUP = re.compile(r"(^|\.)azurerm_resource_group\.[^.]+$")
INDIRECTION = ("var.", "module.", "local.", "each.", "count.")


def listed(value):
    return value if isinstance(value, list) else [] if value is None else [value]


def reached_by(action, resource):
    """([(type, region or None)] a statement's action reaches on a resource that names no one thing, whether the
    action belongs to a service the table does not know)."""
    if not isinstance(action, str) or not isinstance(resource, str): return [], False
    service, region = "*", None
    if resource not in ("*", "arn:aws:s3:::*", "arn:aws:s3:::*/*"):
        if not WIDE_ARN.fullmatch(resource): return [], False
    if resource != "*":
        service, region = resource.split(":")[2:4]
        region = None if region in ("", "*") else region
    names = ARN_SERVICES.get(service, (service,))
    out = []
    for name, (actions, types) in ACTIONS.items():
        if service != "*" and name not in names: continue
        if any(fnmatchcase(f"{name}:{a}".lower(), action.lower()) for a in actions):
            out += [(t, None if region is None else ("region", region)) for t in types]
    prefix = action.split(":")[0].lower()
    return out, ":" in action and "*" not in prefix and prefix not in ACTIONS and prefix not in HARMLESS


def unsure(refs):
    """Whether a choice may lead to what was not followed: a variable, local, module output or data source."""
    return any(r.startswith(("var.", "local.", "module.", "data.")) for r in refs) \
        and not any(r.startswith("@") and not r.startswith(PASSED) for r in refs)


class Wide:
    def __init__(self, plan, configuration, inventory, tf_dir=None):
        self.sources = Modules(plan, tf_dir)
        # Resources whose group block was taken from what they refer to, how the name is written not being seen.
        self.assumed, self.relied = set(), set()
        self.configuration, self.inventory = configuration, inventory
        configured = [(prefix + r["address"], r)
                      for prefix, module in modules((plan.get("configuration") or {}).get("root_module") or {})
                      for r in module.get("resources", [])]
        self.written = {address: r.get("expressions") or {} for address, r in configured}
        self.provider_of = {address: r.get("provider_config_key") for address, r in configured}
        self.providers = (plan.get("configuration") or {}).get("provider_config") or {}
        self.unknown, self.unread, self.unpaired, self.unplaced = set(), set(), set(), set()

    def values(self, address):
        return (self.inventory.get(address) or {}).get("values") or {}

    def blocks(self, block, argument, kind):
        """The blocks of one type an argument of a block names."""
        prefix, _, named = self.configuration[block]
        found = (block_named(prefix, ref) for ref in named.get(argument, []))
        return [b for b in dict.fromkeys(found) if b.removeprefix(prefix).split(".")[-2] == kind or f".{kind}." in f".{b}"]

    def instances(self, block, argument, address, target):
        """The instances of `target` that this instance of `block` can mean by what `argument` says."""
        prefix, _, named = self.configuration[block]
        refs = named.get(argument, [])
        found = [a for a in self.inventory if unindexed(a) == unindexed(target) and agrees(address, a)]
        followed = [r for r in refs if r.startswith("@") and block_named(prefix, r) == target]
        if followed: found = [a for a in found if any(fits(address, a, r) for r in followed)]
        keys = picked(refs, target)
        if keys: return [a for a in found if key_of(a) in keys]
        if any(r in ("@each.key", "@count.index") for r in refs):
            return [a for a in found if key_of(a) is None or key_of(a) in module_keys(address)] or found
        if any(r in ("each.key", "count.index") for r in refs):
            return [a for a in found if key_of(a) is None or key_of(a) == key_of(address)] or found
        return found

    def statements(self, block, address):
        """[(actions, resources)] of the Allow statements of a block's policy, as far as the plan knows them."""
        text = self.values(address).get("policy")
        if isinstance(text, str):
            try: held = listed(json.loads(text).get("Statement"))
            except (ValueError, AttributeError): return []
            out = []
            for s in held:
                if not isinstance(s, dict) or s.get("Effect") != "Allow": continue
                if "NotAction" in s or "NotResource" in s: self.unread.add(address)
                else: out.append((listed(s.get("Action")), listed(s.get("Resource"))))
            return out
        out = []
        for document in self.blocks(block, "policy", "aws_iam_policy_document"):
            constant = lambda s, name: (s.get(name) or {}).get("constant_value")
            for s in self.written.get(unindexed(document), {}).get("statement", []):
                if constant(s, "effect") == "Deny": continue
                if "not_actions" in s or "not_resources" in s: self.unread.add(address)
                else: out.append((listed(constant(s, "actions")), listed(constant(s, "resources"))))
        return out

    def aws(self, block, kind, address):
        arn = self.values(address).get("policy_arn")
        if isinstance(arn, str) and arn.startswith("arn:aws") and ":iam::aws:policy/" in arn:
            name = arn.rsplit("/", 1)[-1]
            if name not in MANAGED: self.unknown.add(f"{name} ({address})")
            return {(t, None) for t in MANAGED.get(name, ())}
        held = []
        if kind.endswith("_attachment"):
            for policy in self.blocks(block, "policy_arn", "aws_iam_policy"):
                planned = any(unindexed(a) == unindexed(policy) for a in self.inventory)
                found = self.instances(block, "policy_arn", address, policy) if planned else [policy]
                texts = [self.statements(policy, instance) for instance in found]
                # Several could be meant: only what they all say can be charged to this grant.
                if any(t != texts[0] for t in texts): self.unread.add(address)
                elif texts: held += texts[0]
        else:
            held = self.statements(block, address)
        out = set()
        for actions, resources in held:
            for action in actions:
                for resource in resources:
                    reached, unknown = reached_by(action, resource)
                    out.update(reached)
                    if unknown: self.unknown.add(f"{action} ({address})")
        return out

    def azure_scope(self, block, address):
        """("*", None) for a subscription, ("group", name) for a resource group, ("group at", address) for one whose
        name is not known until apply, else None."""
        scope = self.values(address).get("scope")
        if isinstance(scope, str):
            match = SCOPE.fullmatch(scope)
            return None if not match else ("group", match[1]) if match[1] else ("*", None)
        prefix, _, named = self.configuration[block]
        refs = named.get("scope", [])
        followed = [r for r in refs if r.startswith("@") and not r.startswith(PASSED)]
        written = most_specific([r for r in refs if not r.startswith("@")])
        subscriptions = [r for r in written if SUBSCRIPTION.match(r)]
        groups = [r for r in (*written, *followed) if RESOURCE_GROUP.search(block_named(prefix, r))]
        rest = [r for r in written if r not in subscriptions and r not in groups]
        direct = [r for r in rest if not r.startswith(INDIRECTION)]
        if groups:
            # Something narrower than the group: a named resource is compared as such, anything else is not known.
            if direct:
                if not any(r.startswith("azurerm_") for r in direct): self.unread.add(address)
                return None
            target = block_named(prefix, groups[0])
            found = self.instances(block, "scope", address, target) or [target]
            constant = self.written.get(unindexed(target), {}).get("name", {}).get("constant_value")
            names = {self.values(a).get("name") or constant for a in found}
            if len(names) == 1 and None not in names: return "group", names.pop()
            one = len({block_named(prefix, r) for r in groups}) == 1 and not unsure(refs) \
                and self.plainly(block, "scope") is not False
            if one and len(found) == 1 and found[0] in self.inventory: return "group at", found[0]
            self.unread.add(address)
        elif subscriptions:
            if not rest: return "*", None
            if not any(r.startswith("azurerm_") for r in rest): self.unread.add(address)
        elif rest and not direct and not followed:
            self.unread.add(address)
        return None

    def reaches(self, address):
        """{(type, limit)} a grant reaches beyond any resource it names. A limit is (attribute, value) a target must
        not contradict, or None."""
        block = unindexed(address)
        if block not in self.configuration: return set()
        kind = self.configuration[block][1]
        if kind.startswith("aws_iam_"): return self.aws(block, kind, address)
        role = self.values(address)
        if kind == "azurerm_role_assignment":
            scope = self.azure_scope(block, address)
            if not scope: return set()
            name, table = role.get("role_definition_name"), AZURE
            limit = (scope[0], scope[1]) if scope[1] else None
        elif GOOGLE_WIDE.match(kind):
            name, table = role.get("role"), GOOGLE
            limit = ("project", role["project"]) if isinstance(role.get("project"), str) else None
        else:
            return set()
        short = name.removeprefix("roles/") if isinstance(name, str) else ""
        for pattern, types in table:
            if re.fullmatch(pattern, short): return {(t, limit) for t in types}
        self.unknown.add(f"{name or 'a role given by id'} ({address})")
        return set()

    def parents(self, address):
        """The resources a resource is kept in. Only those say where it is, not a network or a key it merely names."""
        written = self.written.get(unindexed(address), {})
        kept = {name: value for name, value in written.items()
                if re.search(r"(server|account|namespace|cluster|vault|cache|eventhub)_(id|name)$", name)}
        for ref in every_reference(kept):
            block = block_named(in_module(address), ref)
            yield from (a for a in self.inventory if unindexed(a) == unindexed(block))

    def plainly(self, block, argument):
        prefix = self.configuration[block][0]
        return self.sources.plainly(prefix, block[len(prefix):], argument)

    def group_at(self, address, seen=()):
        """The resource group block instance a resource is in, by what its configuration refers to. False: it names
        its group outright, so it is not one yet to be named. None: that cannot be told."""
        block = unindexed(address)
        if block not in self.configuration: return None
        if "resource_group_name" not in self.written.get(block, {}):
            kept = [p for p in self.parents(address) if p not in (*seen, address)]
            found = {self.group_at(p, (*seen, address)) for p in kept}
            if any(p in self.assumed for p in kept): self.assumed.add(address)
            found.discard(None)
        elif isinstance(self.values(address).get("resource_group_name"), str):
            return False
        else:
            prefix, _, named = self.configuration[block]
            found = set()
            refs = named.get("resource_group_name", [])
            written = self.plainly(block, "resource_group_name")
            if unsure(refs) or written is False: return None
            if written is None: self.assumed.add(address)
            for ref in refs:
                other = block_named(prefix, ref)
                if other not in self.configuration: continue
                if self.configuration[other][1] == "azurerm_resource_group":
                    found.update(self.instances(block, "resource_group_name", address, other))
                    continue
                # Of any other resource, only its own resource_group_name says its group.
                if ref.startswith("@") or not ref.endswith(".resource_group_name"): continue
                for held in self.instances(block, "resource_group_name", address, other):
                    if held not in (*seen, address):
                        found.add(self.group_at(held, (*seen, address)))
        return found.pop() if len(found) == 1 else None

    def group_of(self, address, seen=()):
        """The resource group of a resource: its own, or that of what it is kept in."""
        own = self.values(address).get("resource_group_name")
        written = self.written.get(unindexed(address), {})
        if own or "resource_group_name" in written: return own
        for parent in self.parents(address):
            if parent in (*seen, address): continue
            found = self.group_of(parent, (*seen, address))
            if found: return found
        return None

    def setting(self, address, attribute):
        """A resource's project or region: its own, or the constant its provider sets where it writes none."""
        value = self.values(address).get(attribute)
        block = unindexed(address)
        if value is not None or attribute in self.written.get(block, {}): return value
        provider = self.providers.get(self.provider_of.get(block)) or {}
        return (provider.get("expressions") or {}).get(attribute, {}).get("constant_value")

    def within(self, target, limit):
        """Whether a target is inside a limit, as far as the plan says."""
        if limit is None: return True
        attribute, value = limit
        if attribute == "group at":
            at = self.group_at(target)
            if at is None: self.unplaced.add(target)
            if at == value and target in self.assumed: self.relied.add(target)
            return at == value
        if attribute != "group":
            return self.setting(target, attribute) in (value, None)
        group = self.group_of(target)
        if group is None: self.unplaced.add(target)
        return group is not None and group.lower() == value.lower()

    def paths(self, held, holders):
        """[(source address, target address, grant)] for what each (source, grants, sure) reaches among the parts."""
        out = []
        for source, grants, sure in sorted(held):
            for grant in grants:
                reach = self.reaches(grant)
                if not reach: continue
                if not sure:
                    self.unpaired.add(unindexed(grant))
                    continue
                cloud = self.inventory[grant]["type"].split("_")[0] + "_"
                for target in holders:
                    if target == source or target not in self.inventory: continue
                    kind = self.inventory[target]["type"]
                    if not kind.startswith(cloud): continue
                    if any(fnmatchcase(kind, t) and self.within(target, limit) for t, limit in sorted(reach, key=str)):
                        out.append((source, target, unindexed(grant)))
        return out

    def notes(self):
        notes = []
        if self.unknown:
            notes.append("roles, policies and actions not known here, so what they reach beyond named resources was not "
                         "judged: " + ", ".join(sorted(self.unknown)))
        if self.unread:
            notes.append(f"statements or scopes not judged (NotAction, NotResource, an unknown scope or policy): "
                         f"{', '.join(sorted(self.unread))}")
        if self.unpaired:
            notes.append(f"grants on everything not judged, as the configuration does not say which part each instance "
                         f"is for: {', '.join(sorted(self.unpaired))}")
        if self.relied:
            notes.append(f"taken to be in a resource group from what resource_group_name refers to, as the plan does "
                         f"not show how the name is written (--tf-dir checks it): {', '.join(sorted(self.relied))}")
        if self.unplaced:
            notes.append(f"resource group not known, so a grant on a group was not judged for: "
                         f"{', '.join(sorted(self.unplaced))}")
        return notes
