//! `tools/wide.py`: grants that name no one resource: "*", a resource group, a subscription, a
//! project. Each is turned into the kinds of resource it reaches. Only what moves data or invokes
//! something counts. What a table here does not know is named, never guessed.

use super::Holders;
use super::grants::{Holding, PASSED, key_of, module_keys, starts};
use crate::py::{self, files::fnmatch, truthy};
use crate::terraform::follow::{self, Modules};
use crate::terraform::refs::{
    self, Configuration, agrees, block_named, every_reference, fits, in_module, picked, regex,
    unindexed,
};
use crate::terraform::{self, Plan, Resources, Unparsed};
use fancy_regex::Regex;
use indexmap::{IndexMap, IndexSet};
use serde_json::Value;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::Path;
use std::sync::LazyLock;

/// AWS: the actions that move data, by service, and the types they reach.
const ACTIONS: &[(&str, &[&str], &[&str])] = &[
    (
        "s3",
        &[
            "GetObject",
            "GetObjectVersion",
            "PutObject",
            "DeleteObject",
            "DeleteObjectVersion",
            "ListBucket",
        ],
        &["aws_s3_bucket"],
    ),
    (
        "dynamodb",
        &[
            "GetItem",
            "PutItem",
            "UpdateItem",
            "DeleteItem",
            "Query",
            "Scan",
            "BatchGetItem",
            "BatchWriteItem",
            "PartiQLSelect",
            "PartiQLInsert",
            "PartiQLUpdate",
            "PartiQLDelete",
            "GetRecords",
        ],
        &["aws_dynamodb_table"],
    ),
    (
        "lambda",
        &["InvokeFunction", "InvokeFunctionUrl", "InvokeAsync"],
        &["aws_lambda_function"],
    ),
    (
        "sqs",
        &["SendMessage", "ReceiveMessage", "DeleteMessage"],
        &["aws_sqs_queue"],
    ),
    ("sns", &["Publish", "Subscribe"], &["aws_sns_topic"]),
    (
        "kinesis",
        &["PutRecord", "PutRecords", "GetRecords"],
        &["aws_kinesis_stream"],
    ),
    (
        "firehose",
        &["PutRecord", "PutRecordBatch"],
        &["aws_kinesis_firehose_delivery_stream"],
    ),
    (
        "kafka-cluster",
        &["Connect", "ReadData", "WriteData"],
        &["aws_msk_cluster", "aws_msk_serverless_cluster"],
    ),
    ("events", &["PutEvents"], &["aws_cloudwatch_event_bus"]),
    (
        "states",
        &["StartExecution", "StartSyncExecution"],
        &["aws_sfn_state_machine"],
    ),
    (
        "secretsmanager",
        &["GetSecretValue", "PutSecretValue"],
        &["aws_secretsmanager_secret"],
    ),
    ("elasticache", &["Connect"], &["aws_elasticache_*"]),
    (
        "rds-data",
        &["ExecuteStatement", "BatchExecuteStatement"],
        &["aws_rds_cluster"],
    ),
    (
        "rds-db",
        &["connect"],
        &["aws_db_instance", "aws_rds_cluster"],
    ),
    (
        "es",
        &["ESHttpGet", "ESHttpPost", "ESHttpPut"],
        &["aws_opensearch_domain"],
    ),
    (
        "neptune-db",
        &["connect", "ReadDataViaQuery"],
        &["aws_neptune_cluster"],
    ),
    (
        "redshift",
        &["GetClusterCredentials"],
        &["aws_redshift_cluster"],
    ),
    (
        "redshift-data",
        &["ExecuteStatement"],
        &["aws_redshift_cluster", "aws_redshiftserverless_workgroup"],
    ),
];
/// Services that move none of a part's data, so their actions are passed over without a word.
const HARMLESS: &[&str] = &[
    "application-autoscaling",
    "autoscaling",
    "cloudformation",
    "cloudtrail",
    "cloudwatch",
    "ec2",
    "ec2messages",
    "ecr",
    "ecs",
    "eks",
    "elasticloadbalancing",
    "iam",
    "kms",
    "logs",
    "servicediscovery",
    "ssm",
    "ssmmessages",
    "sts",
    "tag",
    "xray",
];
/// Where the service in an ARN is not the one its actions are written under.
const ARN_SERVICES: &[(&str, &[&str])] = &[
    ("rds", &["rds-data"]),
    ("redshift", &["redshift", "redshift-data"]),
    ("kafka", &["kafka-cluster"]),
];
/// Every type an action reaches: what "AdministratorAccess" and "PowerUserAccess" are given.
static AWS_ALL: LazyLock<Vec<&'static str>> = LazyLock::new(|| {
    let all: IndexSet<&str> = ACTIONS.iter().flat_map(|a| a.2.iter().copied()).collect();
    all.into_iter().collect()
});
const EVERYTHING: &[&str] = &["*all*"];
/// AWS managed policies, by name. An empty list reaches no part.
const MANAGED: &[(&str, &[&str])] = &[
    ("AdministratorAccess", EVERYTHING),
    ("PowerUserAccess", EVERYTHING),
    ("ReadOnlyAccess", &["aws_s3_bucket", "aws_dynamodb_table"]),
    ("AmazonS3FullAccess", &["aws_s3_bucket"]),
    ("AmazonS3ReadOnlyAccess", &["aws_s3_bucket"]),
    ("AmazonDynamoDBFullAccess", &["aws_dynamodb_table"]),
    ("AmazonDynamoDBReadOnlyAccess", &["aws_dynamodb_table"]),
    ("AWSLambda_FullAccess", &["aws_lambda_function"]),
    ("AWSLambdaRole", &["aws_lambda_function"]),
    ("AmazonRDSDataFullAccess", &["aws_rds_cluster"]),
    ("AmazonSQSFullAccess", &["aws_sqs_queue"]),
    ("AmazonSNSFullAccess", &["aws_sns_topic"]),
    ("AmazonKinesisFullAccess", &["aws_kinesis_stream"]),
    ("SecretsManagerReadWrite", &["aws_secretsmanager_secret"]),
    ("AWSLambdaBasicExecutionRole", &[]),
    ("AWSLambdaVPCAccessExecutionRole", &[]),
    ("AWSXRayDaemonWriteAccess", &[]),
    ("AmazonECSTaskExecutionRolePolicy", &[]),
    ("AmazonSSMManagedInstanceCore", &[]),
    ("CloudWatchAgentServerPolicy", &[]),
    ("AmazonEC2ContainerRegistryReadOnly", &[]),
];
/// Owner, Contributor, owner and editor: every kind of their own cloud that holds or serves data.
const AZURE_ALL: &[&str] = &[
    "azurerm_storage_account",
    "azurerm_mssql_*",
    "azurerm_postgresql_*",
    "azurerm_mysql_*",
    "azurerm_cosmosdb_*",
    "azurerm_redis_*",
    "azurerm_managed_redis",
    "azurerm_key_vault",
    "azurerm_servicebus_*",
    "azurerm_eventhub*",
    "azurerm_*_web_app",
    "azurerm_*_function_app",
    "azurerm_app_service",
    "azurerm_container_app*",
    "azurerm_*_virtual_machine",
    "azurerm_kubernetes_cluster",
];
const GOOGLE_ALL: &[&str] = &[
    "google_storage_bucket",
    "google_sql_database_instance",
    "google_alloydb_instance",
    "google_spanner_database",
    "google_bigquery_dataset",
    "google_bigtable_instance",
    "google_firestore_database",
    "google_redis_*",
    "google_pubsub_*",
    "google_secret_manager_secret",
    "google_cloud_run_*",
    "google_cloudfunctions*",
    "google_compute_instance",
    "google_container_cluster",
];
/// Azure built-in roles. The first pattern that matches counts.
const AZURE: &[(&str, &[&str])] = &[
    (r"Owner|Contributor", AZURE_ALL),
    (r"Storage Blob Delegator", &[]),
    (
        r"Storage (Blob|Queue|Table|File) .*|Storage Account (Contributor|Key Operator Service Role)|Reader and Data Access",
        &["azurerm_storage_account"],
    ),
    (r"SQL (DB|Server) Contributor", &["azurerm_mssql_*"]),
    (
        r"Cosmos DB Operator|DocumentDB Account Contributor",
        &["azurerm_cosmosdb_*"],
    ),
    (
        r"Redis Cache Contributor",
        &["azurerm_redis_*", "azurerm_managed_redis"],
    ),
    (
        r"Website Contributor|Web Plan Contributor",
        &[
            "azurerm_*_web_app",
            "azurerm_*_function_app",
            "azurerm_app_service",
        ],
    ),
    (
        r"Virtual Machine Contributor",
        &["azurerm_*_virtual_machine"],
    ),
    (
        r"Azure Kubernetes Service .*",
        &["azurerm_kubernetes_cluster"],
    ),
    (
        r"Key Vault (Administrator|Secrets (User|Officer)|Crypto .*|Certificates? .*)",
        &["azurerm_key_vault"],
    ),
    (r"Azure Service Bus Data .*", &["azurerm_servicebus_*"]),
    (r"Azure Event Hubs Data .*", &["azurerm_eventhub*"]),
    (
        r"Reader|AcrPull|AcrPush|Monitoring .*|Log Analytics .*|Key Vault .*|Network Contributor|DNS Zone Contributor",
        &[],
    ),
];
const GOOGLE: &[(&str, &[&str])] = &[
    (r"owner|editor", GOOGLE_ALL),
    (
        r"storage\.(admin|objectAdmin|objectViewer|objectCreator|objectUser)",
        &["google_storage_bucket"],
    ),
    (
        r"cloudsql\.(admin|editor|client|instanceUser)",
        &["google_sql_database_instance"],
    ),
    (
        r"alloydb\.(admin|client|databaseUser)",
        &["google_alloydb_instance"],
    ),
    (
        r"spanner\.(admin|databaseAdmin|databaseUser|databaseReader)",
        &["google_spanner_database"],
    ),
    (
        r"bigquery\.(admin|dataOwner|dataEditor|dataViewer)",
        &["google_bigquery_dataset"],
    ),
    (
        r"bigtable\.(admin|user|reader)",
        &["google_bigtable_instance"],
    ),
    (
        r"datastore\.(owner|user|viewer)",
        &["google_firestore_database"],
    ),
    (r"redis\.(admin|editor)", &["google_redis_*"]),
    (
        r"pubsub\.(admin|editor|publisher|subscriber)",
        &["google_pubsub_*"],
    ),
    (
        r"secretmanager\.(admin|secretAccessor|secretVersionAdder|secretVersionManager)",
        &["google_secret_manager_secret"],
    ),
    (
        r"run\.(admin|developer|invoker|servicesInvoker)",
        &["google_cloud_run_*"],
    ),
    (
        r"cloudfunctions\.(admin|developer|invoker)",
        &["google_cloudfunctions*"],
    ),
    (
        concat!(
            r"viewer|logging\..*|monitoring\..*|cloudtrace\..*|cloudprofiler\..*|errorreporting\..*|artifactregistry\..*",
            r"|secretmanager\..*|pubsub\..*|iam\.serviceAccount.*"
        ),
        &[],
    ),
];
const INDIRECTION: [&str; 5] = ["var.", "module.", "local.", "each.", "count."];
/// How far what a resource is kept in is followed, and how many times in one plan.
const DEEPEST: usize = 100;
const STEPS: usize = 1_500_000;

static GOOGLE_WIDE: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^google_(project|folder)_iam_(member|binding)$"));
static WIDE_ARN: LazyLock<Regex> = LazyLock::new(|| {
    regex(concat!(
        r"^arn:aws[\w-]*:[\w-]+:[^:]*:[^:]*:(\*|table/\*|function:\*|db:\*|cluster:\*|cluster/\*|dbuser:\*/\*",
        r"|domain/\*|secret:\*|stream/\*|deliverystream/\*|stateMachine:\*|event-bus/\*|replicationgroup:\*)\z"
    ))
});
static SCOPE: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^/subscriptions/[^/]+(?:/resourceGroups/([^/]+))?/?\z"));
static SUBSCRIPTION: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^data\.azurerm_(subscription|client_config)\."));
static RESOURCE_GROUP: LazyLock<Regex> =
    LazyLock::new(|| regex(r"(^|\.)azurerm_resource_group\.[^.]+$"));
static KEPT_IN: LazyLock<Regex> =
    LazyLock::new(|| regex(r"(server|account|namespace|cluster|vault|cache|eventhub)_(id|name)$"));
static AZURE_ROLES: LazyLock<Vec<(Regex, &'static [&'static str])>> =
    LazyLock::new(|| whole(AZURE));
static GOOGLE_ROLES: LazyLock<Vec<(Regex, &'static [&'static str])>> =
    LazyLock::new(|| whole(GOOGLE));

static NOTHING: Value = Value::Null;

/// A table of roles with each pattern made to match a whole name.
fn whole(
    table: &'static [(&'static str, &'static [&'static str])],
) -> Vec<(Regex, &'static [&'static str])> {
    table
        .iter()
        .map(|(pattern, types)| (regex(&format!(r"^(?:{pattern})\z")), *types))
        .collect()
}

fn matches(pattern: &Regex, text: &str) -> bool {
    refs::found(pattern, text)
}

fn listed(value: &Value) -> Vec<Value> {
    match value {
        Value::Array(items) => items.clone(),
        Value::Null => Vec::new(),
        one => vec![one.clone()],
    }
}

/// How far a grant on many resources goes.
#[derive(Clone, PartialEq, Debug)]
enum Limit {
    Region(String),
    Project(String),
    /// A resource group, by name.
    Group(Value),
    /// A resource group whose name is not known until apply, by its address.
    GroupAt(String),
}

/// (The type, how far) a grant reaches beyond any resource it names.
type Reach = Vec<(&'static str, Option<Limit>)>;

/// What a statement's action reaches on a resource that names no one thing, and whether the
/// action belongs to a service the table does not know.
fn reached_by(action: &Value, resource: &Value) -> (Reach, bool) {
    let (Some(action), Some(resource)) = (action.as_str(), resource.as_str()) else {
        return (Vec::new(), false);
    };
    let (mut service, mut region) = ("*", None);
    if !["*", "arn:aws:s3:::*", "arn:aws:s3:::*/*"].contains(&resource)
        && !matches(&WIDE_ARN, resource)
    {
        return (Vec::new(), false);
    }
    if resource != "*" {
        let mut parts = resource.split(':').skip(2);
        service = parts.next().unwrap_or_default();
        region = parts.next().filter(|r| !["", "*"].contains(r));
    }
    let names = ARN_SERVICES
        .iter()
        .find(|(arn, _)| *arn == service)
        .map(|(_, names)| *names);
    let wanted = action.to_lowercase();
    let mut out = Vec::new();
    for (name, actions, types) in ACTIONS {
        let named = match names {
            Some(names) => names.contains(name),
            None => *name == service,
        };
        if service != "*" && !named {
            continue;
        }
        if actions
            .iter()
            .any(|a| fnmatch(&format!("{name}:{a}").to_lowercase(), &wanted))
        {
            let limit = region.map(|r| Limit::Region(r.to_string()));
            out.extend(types.iter().map(|t| (*t, limit.clone())));
        }
    }
    let prefix = action.split(':').next().unwrap_or_default().to_lowercase();
    let unknown = action.contains(':')
        && !prefix.contains('*')
        && !ACTIONS.iter().any(|a| a.0 == prefix)
        && !HARMLESS.contains(&prefix.as_str());
    (out, unknown)
}

/// Whether a choice may lead to what was not followed: a variable, local, module output or data
/// source.
fn unsure(references: &[String]) -> bool {
    references
        .iter()
        .any(|r| starts(r, &["var.", "local.", "module.", "data."]))
        && !references
            .iter()
            .any(|r| r.starts_with('@') && !starts(r, &PASSED))
}

/// Which resource group block instance a resource is in.
#[derive(Clone, PartialEq, Eq, Hash)]
enum At {
    /// It names its group outright, so it is not one yet to be named.
    Outright,
    Unknown,
    Block(String),
}

type Statements = Vec<(Vec<Value>, Vec<Value>)>;

pub struct Wide<'a> {
    sources: Modules<'a>,
    configuration: &'a Configuration,
    resources: &'a Resources<'a>,
    /// Resource addresses by their block without keys.
    by_block: HashMap<String, Vec<&'a str>>,
    written: HashMap<String, &'a Value>,
    provider_of: HashMap<String, &'a str>,
    providers: &'a Value,
    /// Resources whose group block was taken from what they refer to, how the name is written
    /// not being seen.
    assumed: HashSet<String>,
    relied: BTreeSet<String>,
    unknown: BTreeSet<String>,
    unread: BTreeSet<String>,
    unpaired: BTreeSet<String>,
    unplaced: BTreeSet<String>,
    steps: usize,
    /// Where each target was found to be, which every grant with a limit asks again.
    group_blocks: HashMap<&'a str, At>,
    group_names: HashMap<&'a str, &'a Value>,
}

impl<'a> Wide<'a> {
    pub fn new(
        plan: &'a Plan,
        configuration: &'a Configuration,
        resources: &'a Resources<'a>,
        tf_dir: Option<&Path>,
    ) -> Result<Wide<'a>, String> {
        let mut written = HashMap::new();
        let mut provider_of = HashMap::new();
        for (prefix, module) in terraform::modules(plan.configuration())? {
            for r in terraform::items(&module["resources"], "\"resources\"")? {
                let address = terraform::text(&r["address"], "a resource's \"address\"")?;
                let address = format!("{prefix}{address}");
                if let Some(key) = r["provider_config_key"].as_str() {
                    provider_of.insert(address.clone(), key);
                }
                written.insert(address, &r["expressions"]);
            }
        }
        let mut by_block: HashMap<String, Vec<&str>> = HashMap::new();
        for address in resources.keys() {
            by_block
                .entry(unindexed(address))
                .or_default()
                .push(address);
        }
        Ok(Wide {
            sources: Modules::new(plan, tf_dir)?,
            configuration,
            resources,
            by_block,
            written,
            provider_of,
            providers: &plan.json["configuration"]["provider_config"],
            assumed: HashSet::new(),
            relied: BTreeSet::new(),
            unknown: BTreeSet::new(),
            unread: BTreeSet::new(),
            unpaired: BTreeSet::new(),
            unplaced: BTreeSet::new(),
            steps: 0,
            group_blocks: HashMap::new(),
            group_names: HashMap::new(),
        })
    }

    fn value(&self, address: &str, name: &str) -> &'a Value {
        let resources: &'a Resources<'a> = self.resources;
        resources.get(address).map_or(&NOTHING, |r| &r.values[name])
    }

    /// The expressions of a resource block as the configuration holds them.
    fn expressions(&self, block: &str) -> &'a Value {
        self.written.get(block).copied().unwrap_or(&NOTHING)
    }

    fn of_block(&self, block: &str) -> &[&'a str] {
        self.by_block
            .get(&unindexed(block))
            .map_or(&[], Vec::as_slice)
    }

    fn named(&self, block: &str, argument: &str) -> (&'a str, &'a [String]) {
        let configuration: &'a Configuration = self.configuration;
        configuration.get(block).map_or(("", &[][..]), |b| {
            let named = b.named.get(argument).map_or(&[][..], Vec::as_slice);
            (b.prefix.as_str(), named)
        })
    }

    /// The blocks of one type an argument of a block names.
    fn blocks(&self, block: &str, argument: &str, kind: &str) -> Result<IndexSet<String>, String> {
        let (prefix, references) = self.named(block, argument);
        let inner = format!(".{kind}.");
        let mut found = IndexSet::new();
        for reference in references {
            let named = block_named(prefix, reference);
            let local = named.strip_prefix(prefix).unwrap_or(&named);
            // Python takes the piece before the last, and stops where there is none.
            if !local.contains('.') {
                return Err("a reference of the plan names no resource".into());
            }
            if local.rsplit('.').nth(1) == Some(kind) || format!(".{named}").contains(&inner) {
                found.insert(named);
            }
        }
        Ok(found)
    }

    /// The instances of `target` that this instance of `block` can mean by what `argument` says.
    fn instances(&self, block: &str, argument: &str, address: &str, target: &str) -> Vec<&'a str> {
        let (prefix, references) = self.named(block, argument);
        let mut found: Vec<&str> = self
            .of_block(target)
            .iter()
            .copied()
            .filter(|a| agrees(address, a))
            .collect();
        let followed: Vec<&String> = references
            .iter()
            .filter(|r| r.starts_with('@') && block_named(prefix, r) == target)
            .collect();
        if !followed.is_empty() {
            found.retain(|a| followed.iter().any(|r| fits(address, a, r)));
        }
        let keys: Vec<String> = picked(references, target).iter().map(py::hashed).collect();
        if !keys.is_empty() {
            found.retain(|a| key_of(a).is_some_and(|k| keys.contains(&k)));
            return found;
        }
        let either = |names: [&str; 2]| references.iter().any(|r| names.contains(&r.as_str()));
        let near: Vec<&str> = if either(["@each.key", "@count.index"]) {
            let levels = module_keys(address);
            let among = |a: &&str| key_of(a).is_none_or(|k| levels.contains(&k));
            found.iter().copied().filter(among).collect()
        } else if either(["each.key", "count.index"]) {
            let own = key_of(address);
            let same = |a: &&str| key_of(a).is_none_or(|k| Some(k) == own);
            found.iter().copied().filter(same).collect()
        } else {
            return found;
        };
        if near.is_empty() { found } else { near }
    }

    /// Whether Terraform marks a value of a resource sensitive: a name read from it is not
    /// printed. Python prints it.
    fn hidden(&self, address: &str, argument: &str) -> bool {
        let held = self.resources.get(address);
        held.is_some_and(|r| terraform::holds_true(&r.sensitive[argument]))
    }

    fn unjudged(&mut self, name: &str, address: &str, hidden: bool) {
        let name = if hidden { "(sensitive)" } else { name };
        self.unknown.insert(format!("{name} ({address})"));
    }

    /// (actions, resources) of the Allow statements of a block's policy, as far as the plan
    /// knows them.
    fn statements(&mut self, block: &str, address: &str) -> Result<Statements, String> {
        let mut out = Vec::new();
        if let Some(text) = self.value(address, "policy").as_str() {
            let policy = match terraform::held_json(text) {
                Ok(policy) => policy,
                Err(Unparsed::No) => return Ok(out),
                Err(Unparsed::OnlyPython) => {
                    return Err(format!("the policy of {address} cannot be read"));
                }
            };
            let Value::Object(policy) = policy else {
                return Ok(out);
            };
            for s in listed(policy.get("Statement").unwrap_or(&NOTHING)) {
                let Some(s) = s.as_object() else {
                    continue;
                };
                if s.get("Effect").is_none_or(|e| e != "Allow") {
                    continue;
                }
                if s.contains_key("NotAction") || s.contains_key("NotResource") {
                    self.unread.insert(address.to_string());
                } else {
                    let of = |name: &str| listed(s.get(name).unwrap_or(&NOTHING));
                    out.push((of("Action"), of("Resource")));
                }
            }
            return Ok(out);
        }
        for document in self.blocks(block, "policy", "aws_iam_policy_document")? {
            let written = self.expressions(&unindexed(&document));
            let statements: &[Value] = match written.get("statement") {
                None => &[],
                Some(Value::Array(items)) => items,
                Some(Value::Object(map)) if map.is_empty() => &[],
                Some(Value::String(text)) if text.is_empty() => &[],
                Some(_) => return Err("a \"statement\" of the plan is not a list".into()),
            };
            for s in statements {
                terraform::object(s, "a statement")?;
                let constant = |name: &str| -> Result<&Value, String> {
                    let held = &s[name];
                    if truthy(held) {
                        terraform::object(held, "a statement's setting")?;
                    }
                    Ok(&held["constant_value"])
                };
                if constant("effect")? == "Deny" {
                    continue;
                }
                if s.get("not_actions").is_some() || s.get("not_resources").is_some() {
                    self.unread.insert(address.to_string());
                } else {
                    out.push((listed(constant("actions")?), listed(constant("resources")?)));
                }
            }
        }
        Ok(out)
    }

    fn aws(&mut self, block: &str, kind: &str, address: &str) -> Result<Reach, String> {
        if let Some(arn) = self.value(address, "policy_arn").as_str()
            && arn.starts_with("arn:aws")
            && arn.contains(":iam::aws:policy/")
        {
            let name = arn.rsplit('/').next().unwrap_or_default();
            let Some((_, types)) = MANAGED.iter().find(|(n, _)| *n == name) else {
                self.unjudged(name, address, self.hidden(address, "policy_arn"));
                return Ok(Vec::new());
            };
            let types: &[&str] = if *types == EVERYTHING {
                &AWS_ALL
            } else {
                types
            };
            return Ok(types.iter().map(|t| (*t, None)).collect());
        }
        let mut held = Statements::new();
        let mut hidden = self.hidden(address, "policy");
        if kind.ends_with("_attachment") {
            for policy in self.blocks(block, "policy_arn", "aws_iam_policy")? {
                let found: Vec<String> = if self.of_block(&policy).is_empty() {
                    vec![policy.clone()]
                } else {
                    let found = self.instances(block, "policy_arn", address, &policy);
                    found.iter().map(|a| a.to_string()).collect()
                };
                let mut texts = Vec::new();
                for instance in &found {
                    hidden |= self.hidden(instance, "policy");
                    texts.push(self.statements(&policy, instance)?);
                }
                // Several could be meant: only what they all say can be charged to this grant.
                if texts.windows(2).any(|t| t[0] != t[1]) {
                    self.unread.insert(address.to_string());
                } else if let Some(first) = texts.into_iter().next() {
                    held.extend(first);
                }
            }
        } else {
            held = self.statements(block, address)?;
        }
        let mut out = Reach::new();
        let mut seen = HashSet::new();
        for (actions, resources) in &held {
            for action in actions {
                for resource in resources {
                    let (reached, unknown) = reached_by(action, resource);
                    for one in reached {
                        let limit = match &one.1 {
                            Some(Limit::Region(r)) => Some(r.clone()),
                            _ => None,
                        };
                        if seen.insert((one.0, limit)) {
                            out.push(one);
                        }
                    }
                    if unknown {
                        self.unjudged(&py::string(action), address, hidden);
                    }
                }
            }
            self.step(resources.len().saturating_mul(actions.len()))?;
        }
        Ok(out)
    }

    fn step(&mut self, by: usize) -> Result<(), String> {
        self.steps = self.steps.saturating_add(by.max(1));
        if self.steps > STEPS {
            return Err(format!(
                "the plan's grants are too many to follow (more than {STEPS} steps)"
            ));
        }
        Ok(())
    }

    /// A subscription, a resource group, or nothing this reads.
    fn azure_scope(&mut self, block: &str, address: &str) -> Result<Option<Option<Limit>>, String> {
        let everything = Some(None);
        let group = |name: Value| Some(truthy(&name).then_some(Limit::Group(name)));
        if let Some(scope) = self.value(address, "scope").as_str() {
            return Ok(match SCOPE.captures(scope).ok().flatten() {
                None => None,
                Some(found) => match found.get(1) {
                    Some(name) => group(name.as_str().into()),
                    None => everything,
                },
            });
        }
        let (prefix, references) = self.named(block, "scope");
        let followed: Vec<&String> = references
            .iter()
            .filter(|r| r.starts_with('@') && !starts(r, &PASSED))
            .collect();
        let plain: Vec<String> = references
            .iter()
            .filter(|r| !r.starts_with('@'))
            .cloned()
            .collect();
        let written = follow::most_specific(&plain);
        let (subscriptions, others): (Vec<&String>, Vec<&String>) =
            written.iter().partition(|r| matches(&SUBSCRIPTION, r));
        let is_group = |r: &str| matches(&RESOURCE_GROUP, &block_named(prefix, r));
        let groups: Vec<&String> = written
            .iter()
            .chain(followed.iter().copied())
            .filter(|r| is_group(r))
            .collect();
        let rest: Vec<&&String> = others.iter().filter(|r| !is_group(r)).collect();
        let direct = rest.iter().any(|r| !starts(r, &INDIRECTION));
        if let Some(first) = groups.first() {
            // Something narrower than the group: a named resource is compared as such, anything
            // else is not known.
            if direct {
                let named = rest
                    .iter()
                    .any(|r| !starts(r, &INDIRECTION) && r.starts_with("azurerm_"));
                if !named {
                    self.unread.insert(address.to_string());
                }
                return Ok(None);
            }
            let target = block_named(prefix, first);
            let mut found: Vec<String> = self
                .instances(block, "scope", address, &target)
                .iter()
                .map(|a| a.to_string())
                .collect();
            if found.is_empty() {
                found.push(target.clone());
            }
            let written = self.expressions(&unindexed(&target)).get("name");
            if written.is_some_and(|w| !w.is_object()) {
                return Err("a resource group's name is not written as an argument".into());
            }
            let constant = &self.expressions(&unindexed(&target))["name"]["constant_value"];
            let mut names: Vec<&Value> = found
                .iter()
                .map(|a| {
                    let name = self.value(a, "name");
                    if truthy(name) { name } else { constant }
                })
                .collect();
            if names.iter().any(|n| n.is_array() || n.is_object()) {
                return Err("a resource group's name in the plan is a list or a map".into());
            }
            names.dedup();
            if let [name] = names.as_slice()
                && !name.is_null()
            {
                return Ok(group((*name).clone()));
            }
            let blocks: HashSet<String> = groups.iter().map(|r| block_named(prefix, r)).collect();
            let one = blocks.len() == 1
                && !unsure(references)
                && self.plainly(block, "scope") != Some(false);
            if one
                && let [only] = found.as_slice()
                && self.resources.contains_key(only)
            {
                return Ok(Some(Some(Limit::GroupAt(only.clone()))));
            }
            self.unread.insert(address.to_string());
        } else if !subscriptions.is_empty() {
            if rest.is_empty() {
                return Ok(everything);
            }
            if !rest.iter().any(|r| r.starts_with("azurerm_")) {
                self.unread.insert(address.to_string());
            }
        } else if !rest.is_empty() && !direct && followed.is_empty() {
            self.unread.insert(address.to_string());
        }
        Ok(None)
    }

    /// What a grant reaches beyond any resource it names.
    fn reaches(&mut self, address: &str) -> Result<Reach, String> {
        let block = unindexed(address);
        let configuration: &'a Configuration = self.configuration;
        let Some(entry) = configuration.get(&block) else {
            return Ok(Vec::new());
        };
        let kind = entry.kind.as_str();
        if kind.starts_with("aws_iam_") {
            return self.aws(&block, kind, address);
        }
        let (name, table, limit) = if kind == "azurerm_role_assignment" {
            let Some(limit) = self.azure_scope(&block, address)? else {
                return Ok(Vec::new());
            };
            (
                self.value(address, "role_definition_name"),
                &AZURE_ROLES,
                limit,
            )
        } else if matches(&GOOGLE_WIDE, kind) {
            let project = self.value(address, "project").as_str();
            let limit = project.map(|p| Limit::Project(p.to_string()));
            (self.value(address, "role"), &GOOGLE_ROLES, limit)
        } else {
            return Ok(Vec::new());
        };
        let short = name.as_str().unwrap_or_default();
        let short = short.strip_prefix("roles/").unwrap_or(short);
        for (pattern, types) in table.iter() {
            if matches(pattern, short) {
                return Ok(types.iter().map(|t| (*t, limit.clone())).collect());
            }
        }
        let name = if truthy(name) {
            py::string(name)
        } else {
            "a role given by id".into()
        };
        let hidden = ["role_definition_name", "role"];
        let hidden = hidden.iter().any(|a| self.hidden(address, a));
        self.unjudged(&name, address, hidden);
        Ok(Vec::new())
    }

    /// The resources a resource is kept in. Only those say where it is, not a network or a key it
    /// merely names.
    fn parents(&self, address: &str) -> Vec<&'a str> {
        let Some(written) = self.expressions(&unindexed(address)).as_object() else {
            return Vec::new();
        };
        let prefix = in_module(address);
        written
            .iter()
            .filter(|(name, _)| matches(&KEPT_IN, name))
            .flat_map(|(_, value)| every_reference(value))
            .flat_map(|r| self.of_block(&block_named(prefix, &r)).to_vec())
            .collect()
    }

    fn plainly(&self, block: &str, argument: &str) -> Option<bool> {
        let prefix = self.configuration.get(block)?.prefix.as_str();
        self.sources
            .plainly(prefix, block.get(prefix.len()..)?, argument)
    }

    fn deeper(&mut self, seen: &[&str]) -> Result<(), String> {
        if seen.len() > DEEPEST {
            return Err("the plan's resources are kept in one another too deeply to follow".into());
        }
        self.step(1)
    }

    /// The resource group block instance a resource is in, by what its configuration refers to.
    fn group_at(&mut self, address: &'a str, seen: &mut Vec<&'a str>) -> Result<At, String> {
        self.deeper(seen)?;
        let block = unindexed(address);
        if !self.configuration.contains_key(&block) {
            return Ok(At::Unknown);
        }
        let written = self.expressions(&block);
        let mut found = HashSet::new();
        seen.push(address);
        if written.get("resource_group_name").is_none() {
            let mut kept = self.parents(address);
            kept.retain(|p| !seen.contains(p));
            for parent in &kept {
                found.insert(self.group_at(parent, seen)?);
            }
            if kept.iter().any(|p| self.assumed.contains(*p)) {
                self.assumed.insert(address.to_string());
            }
            found.remove(&At::Unknown);
        } else if self.value(address, "resource_group_name").is_string() {
            seen.pop();
            return Ok(At::Outright);
        } else {
            let (prefix, references) = self.named(&block, "resource_group_name");
            let how = self.plainly(&block, "resource_group_name");
            if unsure(references) || how == Some(false) {
                seen.pop();
                return Ok(At::Unknown);
            }
            if how.is_none() {
                self.assumed.insert(address.to_string());
            }
            for reference in references {
                let other = block_named(prefix, reference);
                let Some(entry) = self.configuration.get(&other) else {
                    continue;
                };
                if entry.kind == "azurerm_resource_group" {
                    let groups = self.instances(&block, "resource_group_name", address, &other);
                    self.step(groups.len())?;
                    found.extend(groups.into_iter().map(|g| At::Block(g.to_string())));
                    continue;
                }
                // Of any other resource, only its own resource_group_name says its group.
                if reference.starts_with('@') || !reference.ends_with(".resource_group_name") {
                    continue;
                }
                for held in self.instances(&block, "resource_group_name", address, &other) {
                    if !seen.contains(&held) {
                        found.insert(self.group_at(held, seen)?);
                    }
                }
            }
        }
        seen.pop();
        Ok(match (found.len(), found.into_iter().next()) {
            (1, Some(one)) => one,
            _ => At::Unknown,
        })
    }

    /// The resource group of a resource: its own, or that of what it is kept in.
    fn group_of(&mut self, address: &'a str, seen: &mut Vec<&'a str>) -> Result<&'a Value, String> {
        self.deeper(seen)?;
        let own = self.value(address, "resource_group_name");
        let written = self.expressions(&unindexed(address));
        if truthy(own) || written.get("resource_group_name").is_some() {
            return Ok(own);
        }
        seen.push(address);
        let mut found = &NOTHING;
        for parent in self.parents(address) {
            if seen.contains(&parent) {
                continue;
            }
            let theirs = self.group_of(parent, seen)?;
            if truthy(theirs) {
                found = theirs;
                break;
            }
        }
        seen.pop();
        Ok(found)
    }

    /// A resource's project or region: its own, or the constant its provider sets where it
    /// writes none.
    fn setting(&self, address: &str, attribute: &str) -> &'a Value {
        let value = self.value(address, attribute);
        let block = unindexed(address);
        if !value.is_null() || self.expressions(&block).get(attribute).is_some() {
            return value;
        }
        let providers: &'a Value = self.providers;
        self.provider_of.get(&block).map_or(&NOTHING, |key| {
            &providers[*key]["expressions"][attribute]["constant_value"]
        })
    }

    /// Whether a target is inside a limit, as far as the plan says.
    fn within(&mut self, target: &'a str, limit: Option<&Limit>) -> Result<bool, String> {
        self.step(1)?;
        Ok(match limit {
            None => true,
            Some(Limit::Region(value)) => {
                let found = self.setting(target, "region");
                found.is_null() || found == value.as_str()
            }
            Some(Limit::Project(value)) => {
                let found = self.setting(target, "project");
                found.is_null() || found == value.as_str()
            }
            Some(Limit::GroupAt(value)) => {
                let at = match self.group_blocks.get(target) {
                    Some(at) => at.clone(),
                    None => {
                        let at = self.group_at(target, &mut Vec::new())?;
                        self.group_blocks.insert(target, at.clone());
                        at
                    }
                };
                if at == At::Unknown {
                    self.unplaced.insert(target.to_string());
                }
                let same = matches!(&at, At::Block(a) if a == value);
                if same && self.assumed.contains(target) {
                    self.relied.insert(target.to_string());
                }
                same
            }
            Some(Limit::Group(value)) => {
                let group = match self.group_names.get(target) {
                    Some(group) => group,
                    None => {
                        let group = self.group_of(target, &mut Vec::new())?;
                        self.group_names.insert(target, group);
                        group
                    }
                };
                if group.is_null() {
                    self.unplaced.insert(target.to_string());
                    return Ok(false);
                }
                match (group.as_str(), value.as_str()) {
                    (Some(group), Some(value)) => group.to_lowercase() == value.to_lowercase(),
                    _ => return Err("a resource group's name in the plan is not text".into()),
                }
            }
        })
    }

    /// (source address, target address, grant) for what each (source, grants, sure) reaches
    /// among the parts.
    pub fn paths(
        &mut self,
        held: &Holding,
        holders: &'a Holders,
    ) -> Result<Vec<(String, &'a str, String)>, String> {
        let resources: &'a Resources<'a> = self.resources;
        // Targets by their type, so a grant looks only at those it can reach.
        let mut targets: IndexMap<&str, Vec<&'a str>> = IndexMap::new();
        for address in holders.keys() {
            if let Some(resource) = resources.get(address) {
                targets.entry(&*resource.kind).or_default().push(address);
            }
        }
        let mut reached: HashMap<&str, Reach> = HashMap::new();
        let mut out = Vec::new();
        for (source, grants, sure) in held {
            for grant in grants {
                if !reached.contains_key(grant.as_str()) {
                    let reach = self.reaches(grant)?;
                    reached.insert(grant, reach);
                }
                let reach = &reached[grant.as_str()];
                if reach.is_empty() {
                    continue;
                }
                if !sure {
                    self.unpaired.insert(unindexed(grant));
                    continue;
                }
                let kind = resources.get(grant).map_or("", |r| &*r.kind);
                let cloud = format!("{}_", kind.split('_').next().unwrap_or_default());
                let mut found = Vec::new();
                for (kind, all) in &targets {
                    if !kind.starts_with(&cloud) {
                        continue;
                    }
                    let limits: Vec<&Option<Limit>> = reach
                        .iter()
                        .filter(|(t, _)| fnmatch(kind, t))
                        .map(|(_, limit)| limit)
                        .collect();
                    if limits.is_empty() {
                        continue;
                    }
                    for target in all {
                        if *target != source {
                            found.push((*target, limits.clone()));
                        }
                    }
                }
                let block = unindexed(grant);
                for (target, limits) in found {
                    for limit in limits {
                        if self.within(target, limit.as_ref())? {
                            out.push((source.clone(), target, block.clone()));
                            break;
                        }
                    }
                }
            }
        }
        self.sources.check_spent()?;
        Ok(out)
    }

    pub fn notes(&self) -> Vec<String> {
        let all = |set: &BTreeSet<String>| {
            let all: Vec<&str> = set.iter().map(String::as_str).collect();
            all.join(", ")
        };
        let said = [
            (
                &self.unknown,
                "roles, policies and actions not known here, so what they reach beyond named resources was not judged",
            ),
            (
                &self.unread,
                "statements or scopes not judged (NotAction, NotResource, an unknown scope or policy)",
            ),
            (
                &self.unpaired,
                "grants on everything not judged, as the configuration does not say which part each instance is for",
            ),
            (
                &self.relied,
                "taken to be in a resource group from what resource_group_name refers to, as the plan does not show how the name is written (--tf-dir checks it)",
            ),
            (
                &self.unplaced,
                "resource group not known, so a grant on a group was not judged for",
            ),
        ];
        said.into_iter()
            .filter(|(set, _)| !set.is_empty())
            .map(|(set, what)| format!("{what}: {}", all(set)))
            .collect()
    }
}
