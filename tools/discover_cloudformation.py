"""Parts and links from CloudFormation templates, SAM and CDK output among them. Nothing is run.

Only logical ids, resource types and references between resources are kept, never a property's value. The
Parameters section is not looked at, so neither is anything marked NoEcho."""
import posixpath, re

import yaml

from discover_deploy import at, entries, items, text
from discover_model import Found, Link, Part, chosen, family, reading, unique
from drift import InputError

TEMPLATE = re.compile(r"\.(ya?ml|json|template|cfn)$")
# What says that a file is meant to be a template, also when it does not parse.
MEANT = re.compile(r"""AWSTemplateFormatVersion|(^|[\s{,])["']?Type["']?[ \t]*:[ \t]*["']?AWS::""", re.MULTILINE)

SERVICES = {f"AWS::{kind}" for kind in (
    # compute
    "Lambda::Function", "Serverless::Function", "ECS::Service", "EKS::Cluster", "EC2::Instance",
    "AutoScaling::AutoScalingGroup", "AppRunner::Service", "ElasticBeanstalk::Environment",
    "StepFunctions::StateMachine", "Serverless::StateMachine",
    # gateways
    "ApiGateway::RestApi", "ApiGatewayV2::Api", "Serverless::Api", "Serverless::HttpApi", "AppSync::GraphQLApi",
    "ElasticLoadBalancing::LoadBalancer", "ElasticLoadBalancingV2::LoadBalancer", "CloudFront::Distribution")}
STORES = {f"AWS::{kind}" for kind in (
    # data
    "RDS::DBInstance", "RDS::DBCluster", "DynamoDB::Table", "DynamoDB::GlobalTable", "Serverless::SimpleTable",
    "ElastiCache::CacheCluster", "ElastiCache::ReplicationGroup", "ElastiCache::ServerlessCache", "MemoryDB::Cluster",
    "Redshift::Cluster", "DocDB::DBCluster", "Neptune::DBCluster", "OpenSearchService::Domain",
    "Elasticsearch::Domain", "S3::Bucket", "EFS::FileSystem",
    # queues
    "SQS::Queue", "SNS::Topic", "Kinesis::Stream", "MSK::Cluster", "MSK::ServerlessCluster", "AmazonMQ::Broker",
    "Events::EventBus",
    # vaults
    "SecretsManager::Secret")}
GATEWAYS = ("ApiGateway", "ApiGatewayV2", "Serverless::Api", "Serverless::HttpApi", "AppSync", "ElasticLoadBalancing",
            "CloudFront")
# Resources that are another name for one that is a part: the property that says which.
STANDS_FOR = {"AWS::Lambda::Alias": "FunctionName", "AWS::Lambda::Version": "FunctionName",
              "AWS::RDS::DBInstance": "DBClusterIdentifier"}
# What a compute resource is run from. Its references are the compute resource's own.
RUN_FROM = {"AWS::ECS::TaskDefinition", "AWS::EC2::LaunchTemplate", "AWS::AutoScaling::LaunchConfiguration"}
# Resources that only join two others: the property naming where it comes from, and the one naming where it goes.
JOINS = {"AWS::ApiGateway::Method": ("RestApiId", "Integration"),
         "AWS::ApiGatewayV2::Integration": ("ApiId", "IntegrationUri"),
         "AWS::Lambda::EventSourceMapping": ("FunctionName", "EventSourceArn"),
         "AWS::SNS::Subscription": ("TopicArn", "Endpoint"),
         "AWS::Events::Rule": ("EventBusName", "Targets"),
         "AWS::Pipes::Pipe": ("Source", "Target")}
TARGET_GROUP = "AWS::ElasticLoadBalancingV2::TargetGroup"
# What sends a load balancer's traffic to target groups. A rule names its listener, which names the load balancer.
ROUTES = {"AWS::ElasticLoadBalancingV2::Listener": ("LoadBalancerArn", "DefaultActions"),
          "AWS::ElasticLoadBalancingV2::ListenerRule": ("ListenerArn", "Actions")}
# Where a compute resource says which role it runs as, and the resources that add to what a role may do.
ROLE_OF = ("Role", "TaskRoleArn", "ExecutionRoleArn")
POLICIES = ("AWS::IAM::Policy", "AWS::IAM::ManagedPolicy")
IMPORT = "import:"   # before the name another stack exports; no logical id has a colon
# ${Name} and ${Name.Attribute} in Fn::Sub; ${!Name} is a literal, and AWS::Region and the like name no resource.
VARIABLE = re.compile(r"\$\{\s*([A-Za-z0-9]+)(?:\.[^}]*)?\s*\}")


def parsed(raw):
    """The top node of a file's text, or None if it does not parse."""
    # Tabs can indent JSON, and YAML does not take them. Inside a JSON string there is no literal tab.
    if raw.lstrip().startswith("{"): raw = raw.replace("\t", " ")
    try:
        return yaml.compose(raw, Loader=yaml.SafeLoader)
    except Exception:   # not only YAMLError: a bad escape or deep nesting raises others
        return None


def resources(top):
    """{logical id: (line, node, type)} of a template, or None if this is not one."""
    if at(top, "Resources") is None: return None
    result = {name: (line, node, text(at(node, "Type"))) for name, (line, node) in entries(at(top, "Resources")).items()}
    result = {name: entry for name, entry in result.items() if entry[2]}
    marked = at(top, "AWSTemplateFormatVersion") is not None
    return result if marked or any(kind.startswith(("AWS::", "Custom::")) for _, _, kind in result.values()) else None


def references(node):
    """The logical ids named under a node by Ref, Fn::GetAtt, Fn::Sub and DependsOn's plain names, in order."""
    result, seen, waiting = [], set(), [node]
    while waiting:
        node = waiting.pop()
        if node is None or id(node) in seen: continue   # an alias can hold itself
        seen.add(id(node))
        function, value = node.tag, node
        if isinstance(node, yaml.MappingNode) and len(node.value) == 1:
            key, inner = node.value[0]
            if key.value in ("Ref", "Fn::GetAtt", "Fn::Sub", "Fn::ImportValue"):
                function, value = "!" + key.value.removeprefix("Fn::"), inner
        if function == "!ImportValue" and text(value) is not None:
            result.append(IMPORT + value.value)
        elif function == "!Ref" and text(value) is not None:
            result.append(value.value)
        elif function == "!GetAtt":
            first = text(value) if text(value) is not None else next(map(text, items(value)), None)
            if first: result.append(first.split(".")[0])
        elif function == "!Sub":
            template, *rest = items(value) or [value]
            own = entries(rest[0]) if rest else {}
            result += [n for n in VARIABLE.findall(text(template) or "") if n not in own]
            waiting += [child for _, child in reversed(list(own.values()))]
        elif isinstance(value, yaml.MappingNode):
            waiting += [child for _, child in reversed(value.value)]
        elif isinstance(value, yaml.SequenceNode):
            waiting += reversed(value.value)
    return result


def named(logical, node):
    """The name of a resource. CDK ends its logical ids with a hash, which says nothing."""
    if "aws:cdk:path" in entries(at(node, "Metadata")): logical = re.sub(r"(?<=.)[0-9A-F]{8}$", "", logical)
    return logical


def words(name):
    """OrdersDBQueue as orders-db-queue."""
    return re.sub(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])", "-", name).lower()


def statements(document):
    """What the Allow statements of a policy document name as their resources."""
    node = at(document, "Statement")
    for statement in items(node) or [node]:
        if text(at(statement, "Effect")) == "Allow": yield from references(at(statement, "Resource"))


def permitted(declared, role):
    """The logical ids a role is given access to, by its own policies and by those that name it."""
    node = declared[role][1]
    result = [n for policy in items(at(node, "Properties", "Policies")) for n in statements(at(policy, "PolicyDocument"))]
    attached = set(references(at(node, "Properties", "ManagedPolicyArns")))
    for logical, (_, other, kind) in declared.items():
        if kind in POLICIES and (logical in attached or role in references(at(other, "Properties", "Roles"))):
            result += statements(at(other, "Properties", "PolicyDocument"))
    return result


def template(found, file, declared, keys, exports):
    """The parts of one template. What it exports is added to `exports`, and the function returned adds the references
    between parts, once every template's exports are known."""
    stem = posixpath.basename(file).split(".")[0]
    parts = {}   # logical id -> Part
    for logical, (line, node, kind) in declared.items():
        if kind not in SERVICES and kind not in STORES: continue
        if kind in STANDS_FOR and set(references(at(node, "Properties", STANDS_FOR[kind]))) & declared.keys(): continue
        name = named(logical, node)
        rule, certainty = "cloudformation resource", "fact"
        if at(node, "Condition") is not None: rule, certainty = f"{rule}, under a condition", "guess"
        parts[logical] = Part(unique(words(name), stem, keys), "database" if kind in STORES else "service", file, line,
                              rule, certainty, family=family(kind) if kind in STORES else None, name=name,
                              ids={("cloudformation", file, logical)})
        found.parts.append(parts[logical])

    def meant(logical):
        """The part a reference to this resource reaches, or None."""
        if logical.startswith(IMPORT):
            given = exports.get(logical.removeprefix(IMPORT), [])
            return given[0] if len(given) == 1 else None
        seen = set()
        while logical in declared and logical not in seen:
            seen.add(logical)
            if logical in parts: return parts[logical]
            _, node, kind = declared[logical]
            if kind not in STANDS_FOR: return None
            logical = next(iter(references(at(node, "Properties", STANDS_FOR[kind]))), None)

    def link(source, target, line, rule="cloudformation reference"):
        if source and target and source is not target:
            found.links.append(Link(source.key, target.key, "TCP", file, line, rule, "guess"))

    def connect():

        groups = {logical for logical, (_, _, kind) in declared.items() if kind == TARGET_GROUP}
        # What is behind each target group: what it lists, and each part that names it, such as an ECS service.
        behind = {group: [meant(n) for n in references(at(declared[group][1], "Properties", "Targets"))] for group in groups}
        for logical, part in parts.items():
            for group in groups.intersection(references(at(declared[logical][1], "Properties"))): behind[group].append(part)

        for logical, (line, node, kind) in declared.items():
            if kind in ROUTES:
                start, actions = (references(at(node, "Properties", name)) for name in ROUTES[kind])
                listener = declared.get(next(iter(start), None))
                if listener and listener[2] in ROUTES: start = references(at(listener[1], "Properties", "LoadBalancerArn"))
                for source in start:
                    for group in groups.intersection(actions):
                        for target in behind[group]: link(meant(source), target, line)
            if kind in JOINS:
                start, end = (references(at(node, "Properties", name)) for name in JOINS[kind])
                for source in start:
                    for target in end: link(meant(source), meant(target), line)
            part = parts.get(logical)
            if not part: continue
            depends = at(node, "DependsOn")
            properties = entries(at(node, "Properties"))
            # A serverless function's events name what calls it, when that is a gateway.
            for other in references(properties.pop("Events", (0, None))[1]):
                target = meant(other)
                calls = target and other in declared and declared[other][2].removeprefix("AWS::").startswith(GATEWAYS)
                link(*((target, part) if calls else (part, target)), line)
            named_here = [n for _, value in properties.values() for n in references(value)]
            named_here += [n.value for n in items(depends) or [depends] if text(n)]
            for other in list(named_here):
                if other in declared and declared[other][2] in RUN_FROM:
                    named_here += references(at(declared[other][1], "Properties"))
            for other in named_here: link(part, meant(other), line)
            if kind not in SERVICES: continue
            runs = [node, *(declared[n][1] for n in named_here if n in declared and declared[n][2] in RUN_FROM)]
            roles = dict.fromkeys(n for one in runs for name in ROLE_OF for n in references(at(one, "Properties", name))
                                  if n in declared and declared[n][2] == "AWS::IAM::Role")
            for other in dict.fromkeys(n for role in roles for n in permitted(declared, role)):
                link(part, meant(other), line, "cloudformation permission")

    return connect


def exported(found, file, top, declared, exports):
    """Adds {name: [part]} for each output exported under a name written out."""
    here = {i[2]: p for p in found.parts for i in p.ids if i[0] == "cloudformation" and i[1] == file}
    for _, output in entries(at(top, "Outputs")).values():
        name = at(output, "Export", "Name")
        if text(name) is None or name.tag != "tag:yaml.org,2002:str": continue
        value = next((here[n] for n in references(at(output, "Value")) if n in here), None)
        exports.setdefault(name.value, []).append(value)


def cloudformation(repo, files, given=()):
    """(what was found, the files of `files` that are templates, for no other reader to take).

    `given` are templates named on the command line, such as CDK output, which Git does not track."""
    found, templates, keys, done = Found(), set(), set(), set()
    exports, waiting = {}, []
    for file in chosen(found, files, TEMPLATE.search):
        with reading(found, file):
            raw = (repo / file).read_text(encoding="utf-8-sig", errors="replace")
            if "Resources" not in raw or "AWS" not in raw: continue
            top = parsed(raw)
            if top is None:
                if MEANT.search(raw): found.unread.append((file, "not YAML"))
                continue
            declared = resources(top)
            if declared is None: continue
            templates.add(file)
            done.add((repo / file).resolve())
            waiting.append((file, template(found, file, declared, keys, exports), top, declared))
    for path in given:
        if path.resolve() in done: continue
        done.add(path.resolve())
        try:
            top = parsed(path.read_text(encoding="utf-8-sig", errors="replace"))
        except OSError as error:
            raise InputError(f"{path.name}: cannot be read ({error.strerror})") from None
        declared = resources(top) if top is not None else None
        if declared is None: raise InputError(f"{path.name}: not a CloudFormation template")
        waiting.append((path.name, template(found, path.name, declared, keys, exports), top, declared))
    for file, _, top, declared in waiting:
        with reading(found, file):
            exported(found, file, top, declared, exports)
    for file, connect, _, _ in waiting:
        with reading(found, file):
            connect()
    return found, templates
