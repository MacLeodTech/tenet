import json, sys, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from discover import discover, written
from discover_cloudformation import cloudformation
from drift import InputError
from test_discover import repo

SECRET = "hunter2-never-shown"

class Routing(unittest.TestCase):
    def links(self, template):
        with repo(**{"app.yaml": "AWSTemplateFormatVersion: 2010-09-09\nResources:\n" + template}) as d:
            found, _ = cloudformation(Path(d), ["app.yaml"])
        return sorted((l.source, l.target, l.certainty) for l in found.links)

    def test_a_load_balancer_reaches_what_its_target_groups_hold(self):
        self.assertEqual(self.links("""  Front: {Type: AWS::ElasticLoadBalancingV2::LoadBalancer}
  Web: {Type: AWS::ElasticLoadBalancingV2::TargetGroup}
  Api: {Type: AWS::ElasticLoadBalancingV2::TargetGroup}
  Hook: {Type: AWS::ElasticLoadBalancingV2::TargetGroup, Properties: {Targets: [{Id: !GetAtt [Handler, Arn]}]}}
  Http:
    Type: AWS::ElasticLoadBalancingV2::Listener
    Properties: {LoadBalancerArn: !Ref Front, DefaultActions: [{TargetGroupArn: !Ref Web}]}
  Rule:
    Type: AWS::ElasticLoadBalancingV2::ListenerRule
    Properties: {ListenerArn: !Ref Http, Actions: [{ForwardConfig: {TargetGroups: [{TargetGroupArn: !Ref Api}, {TargetGroupArn: !Ref Hook}]}}]}
  Shop: {Type: AWS::ECS::Service, Properties: {LoadBalancers: [{TargetGroupArn: !Ref Web}]}}
  Orders: {Type: AWS::AutoScaling::AutoScalingGroup, Properties: {TargetGroupARNs: [!Ref Api]}}
  Handler: {Type: AWS::Lambda::Function}
"""), [("front", "handler", "guess"), ("front", "orders", "guess"), ("front", "shop", "guess")])

    def test_event_rules_and_pipes_join_what_they_name(self):
        self.assertEqual(self.links("""  Bus: {Type: AWS::Events::EventBus}
  Jobs: {Type: AWS::SQS::Queue}
  Done: {Type: AWS::SNS::Topic}
  Handler: {Type: AWS::Lambda::Function}
  Rule:
    Type: AWS::Events::Rule
    Properties: {EventBusName: !Ref Bus, Targets: [{Arn: !GetAtt [Handler, Arn], Id: h}]}
  Pipe:
    Type: AWS::Pipes::Pipe
    Properties: {Source: !GetAtt [Jobs, Arn], Target: !Ref Done}
"""), [("bus", "handler", "guess"), ("jobs", "done", "guess")])


ORDERS = f"""AWSTemplateFormatVersion: 2010-09-09
Parameters:
  Password: {{Type: String, NoEcho: true, Default: {SECRET}}}
Resources:
  OrdersApi:
    Type: AWS::ApiGateway::RestApi
    Properties: {{Name: {SECRET}}}
  Post:
    Type: AWS::ApiGateway::Method
    Properties:
      RestApiId: !Ref OrdersApi
      Integration:
        Uri: !Sub arn:aws:apigateway:${{AWS::Region}}:lambda:path/functions/${{Handler.Arn}}/invocations
  Handler:
    Type: AWS::Lambda::Function
    Properties:
      Environment:
        Variables:
          TABLE: !Ref OrdersTable
          TOPIC: !Sub "${{Events}}"
          DB: !GetAtt [Ledger, Endpoint.Address]
          PASSWORD: !Ref Password
          URL: https://{SECRET}.example.com
          LITERAL: !Sub "${{!Assets}} ${{Vault}}"
          MAPPED: !Sub ["${{Assets}}", {{Assets: plain}}]
  OrdersTable:
    Type: AWS::DynamoDB::Table
    Properties: {{TableName: {SECRET}}}
  Events: {{Type: AWS::SNS::Topic}}
  Jobs: {{Type: AWS::SQS::Queue}}
  Vault: {{Type: AWS::SecretsManager::Secret, Properties: {{SecretString: {SECRET}}}}}
  Assets: {{Type: AWS::S3::Bucket}}
  Ledger: {{Type: AWS::RDS::DBCluster, Properties: {{MasterUserPassword: !Ref Password}}}}
  LedgerWriter:
    Type: AWS::RDS::DBInstance
    Properties: {{DBClusterIdentifier: !Ref Ledger}}
  Worker:
    Type: AWS::Lambda::Function
    DependsOn: Assets
  Live:
    Type: AWS::Lambda::Alias
    Properties: {{FunctionName: !Ref Worker}}
  Poll:
    Type: AWS::Lambda::EventSourceMapping
    Properties: {{FunctionName: !Ref Live, EventSourceArn: !GetAtt Jobs.Arn}}
  Fan:
    Type: AWS::SNS::Subscription
    Properties: {{TopicArn: !Ref Events, Endpoint: !GetAtt Jobs.Arn}}
  Role: {{Type: AWS::IAM::Role}}
"""

ECS = json.dumps({"Resources": {
    "Web": {"Type": "AWS::ECS::Service", "Properties": {"TaskDefinition": {"Ref": "Task"}}},
    "Task": {"Type": "AWS::ECS::TaskDefinition", "Properties": {"ContainerDefinitions": [{"Environment": [
        {"Name": "Q", "Value": {"Fn::GetAtt": ["Queue", "Arn"]}},
        {"Name": "C", "Value": {"Fn::Join": ["", ["x", {"Fn::Sub": "${Cache.RedisEndpoint.Address}:1"}]]}},
        {"Name": "P", "Value": SECRET}]}]}},
    "Queue": {"Type": "AWS::SQS::Queue"},
    "Cache": {"Type": "AWS::ElastiCache::ReplicationGroup"}}}, indent="\t")

SAM = """Transform: AWS::Serverless-2016-10-31
Resources:
  Api:
    Type: AWS::Serverless::HttpApi
  Fn:
    Type: AWS::Serverless::Function
    Properties:
      Events:
        Get: {Type: HttpApi, Properties: {ApiId: !Ref Api}}
        Take: {Type: SQS, Properties: {Queue: !GetAtt Inbox.Arn}}
  Inbox: {Type: AWS::SQS::Queue}
  Maybe: {Type: AWS::Serverless::SimpleTable, Condition: IsProd}
"""


def read(files, given=()):
    with repo(**files) as d:
        found, templates = cloudformation(Path(d), sorted(files), [Path(d) / g for g in given])
    return ({p.key: p for p in found.parts}, {(l.source, l.target): l.certainty for l in found.links},
            dict(found.unread), templates)


class Template(unittest.TestCase):
    def test_compute_stores_queues_gateways_and_vaults_and_nothing_else(self):
        parts, _, _, _ = read({"orders.yaml": ORDERS})
        self.assertEqual({k: p.type for k, p in parts.items()}, {
            "orders-api": "service", "handler": "service", "worker": "service", "orders-table": "database",
            "events": "database", "jobs": "database", "vault": "database", "assets": "database", "ledger": "database"})
        self.assertEqual((parts["handler"].line, parts["handler"].file, parts["handler"].certainty),
                         (14, "orders.yaml", "fact"))
        self.assertEqual(parts["handler"].ids, {("cloudformation", "orders.yaml", "Handler")})

    def test_a_reference_is_a_guessed_connection(self):
        _, links, _, _ = read({"orders.yaml": ORDERS})
        self.assertEqual(links, dict.fromkeys([
            ("orders-api", "handler"), ("handler", "orders-table"), ("handler", "events"), ("handler", "ledger"),
            ("handler", "vault"), ("worker", "assets"), ("worker", "jobs"), ("events", "jobs")], "guess"))

    def test_a_json_task_definition_speaks_for_its_service(self):
        parts, links, _, _ = read({"web.template.json": ECS})
        self.assertEqual(sorted(parts), ["cache", "queue", "web"])
        self.assertEqual(set(links), {("web", "queue"), ("web", "cache")})

    def test_serverless_events_and_conditions(self):
        parts, links, _, _ = read({"template.yaml": SAM})
        self.assertEqual(set(links), {("api", "fn"), ("fn", "inbox")})
        self.assertEqual(parts["maybe"].certainty, "guess")

    def test_one_of_each_type_named_twice_is_two_parts(self):
        one = "Resources:\n  Jobs: {Type: AWS::SQS::Queue}\n"
        parts, _, _, _ = read({"a.yaml": one, "b.yaml": one})
        self.assertEqual(sorted(parts), ["b/jobs", "jobs"])

    def test_other_files_are_not_templates(self):
        _, _, unread, templates = read({
            "compose.yaml": "services: {a: {image: nginx}}\n", "x.json": '{"Resources": "AWS::"}',
            "y.yaml": "Resources:\n  a: {Type: Custom}\n", "none.yaml": "AWSTemplateFormatVersion: 2010-09-09\nResources:\n  R: {Type: AWS::IAM::Role}\n",
            "bad.yaml": "AWSTemplateFormatVersion: 2010-09-09\nResources: [{SECRET\n"})
        self.assertEqual(templates, {"none.yaml"})
        self.assertEqual(unread, {"bad.yaml": "not YAML"})

    def test_a_template_in_a_test_folder_is_named_and_not_read(self):
        parts, _, unread, _ = read({"tests__t.yaml".replace("__", "/"): ORDERS})
        self.assertEqual((parts, unread), ({}, {"tests/t.yaml": "test folder"}))

    def test_aliases_that_hold_themselves_end(self):
        parts, _, _, _ = read({"a.yaml": "Resources:\n  F:\n    Type: AWS::Lambda::Function\n    Properties: &a {x: *a}\n"})
        self.assertEqual(sorted(parts), ["f"])


class Given(unittest.TestCase):
    CDK = json.dumps({"Resources": {
        "OrdersQueue4A7E3555": {"Type": "AWS::SQS::Queue", "Metadata": {"aws:cdk:path": "S/OrdersQueue/Resource"}},
        "CDKMetadata": {"Type": "AWS::CDK::Metadata"}}}, indent=1)

    def test_cdk_output_is_read_and_its_hashes_left_off(self):
        with repo(**{"out.template.json": self.CDK}) as d:
            found, _ = cloudformation(Path(d), [], [Path(d) / "out.template.json"])
        self.assertEqual([(p.key, p.file, p.certainty) for p in found.parts],
                         [("orders-queue", "out.template.json", "fact")])

    def test_a_tracked_file_that_is_also_given_is_read_once(self):
        parts, _, _, _ = read({"t.json": self.CDK}, given=["t.json"])
        self.assertEqual(sorted(parts), ["orders-queue"])

    def test_a_file_that_is_no_template_is_refused_without_quoting_it(self):
        for text in (f"{{{SECRET}", f'{{"a": "{SECRET}"}}', None):
            with repo(**({} if text is None else {"t.json": text})) as d:
                with self.assertRaises(InputError) as error:
                    cloudformation(Path(d), [], [Path(d) / "t.json"])
                self.assertIn("t.json", str(error.exception))
                self.assertNotIn(SECRET, str(error.exception))


class Whole(unittest.TestCase):
    def test_no_value_of_a_property_or_parameter_is_kept(self):
        files = {"orders.yaml": ORDERS, "web.json": ECS}
        with repo(**files) as d:
            found = discover(Path(d), sorted(files))
        design, items = written(found)
        self.assertNotIn("hunter2", design + json.dumps(items) + repr(found))

    def test_no_other_reader_reads_a_template(self):
        files = {"deploy/stack.yaml": f"""AWSTemplateFormatVersion: 2010-09-09
apiVersion: apps/v1
kind: Deployment
metadata: {{name: ghost}}
Resources:
  Fn:
    Type: AWS::Lambda::Function
    Properties: {{DATABASE_URL: postgres://db.example.com/x}}
""", "deploy/app.json": '{"url": "https://pay.example.com"}', "Dockerfile": "FROM alpine\n"}
        with repo(**files) as d:
            found = discover(Path(d), sorted(files))
        self.assertNotIn("ghost", [p.key for p in found.parts])
        self.assertEqual({l.file for l in found.links}, {"deploy/app.json"})


if __name__ == "__main__":
    unittest.main()
