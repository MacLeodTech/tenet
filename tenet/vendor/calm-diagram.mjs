// Built from finos/architecture-as-code 082e7fb18717170c0cb4fda1009e4b5fdb2dd1b1 (calm-diagram). Apache-2.0, see LICENSE and NOTICE. Do not edit.

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/packs/registry.ts
var registry = /* @__PURE__ */ new Map();
function registerPack(pack) {
  registry.set(pack.id, pack);
}
function resolvePackNode(calmType) {
  const colonIdx = calmType.indexOf(":");
  if (colonIdx === -1) return null;
  const packId = calmType.slice(0, colonIdx);
  const pack = registry.get(packId);
  if (!pack) return null;
  return pack.nodes.find((n) => n.typeId === calmType) ?? null;
}

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/packs/definitions/core.ts
var coreColor = {
  bg: "#f8f9fa",
  border: "#6366f1",
  stroke: "#4f46e5",
  badge: "[CALM]"
};
var corePack = {
  id: "core",
  label: "CALM Core",
  version: "1.0.0",
  color: coreColor,
  nodes: [
    {
      typeId: "actor",
      label: "Actor",
      icon: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="12" cy="7" r="4"/><path d="M5.5 21c0-3.5 2.9-6.5 6.5-6.5s6.5 3 6.5 6.5" stroke-linecap="round"/></svg>`,
      color: { bg: "#f0f0ff", border: "#6366f1", stroke: "#4f46e5" },
      description: "A human or external entity that interacts with the system"
    },
    {
      typeId: "system",
      label: "System",
      icon: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="3" width="18" height="18" rx="2"/><rect x="7" y="7" width="10" height="10" rx="1" stroke-width="1.2"/></svg>`,
      color: { bg: "#f0f0ff", border: "#6366f1", stroke: "#4f46e5" },
      description: "A bounded software system within the architecture"
    },
    {
      typeId: "service",
      label: "Service",
      icon: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="12" cy="12" r="3"/><path d="M12 1v2m0 18v2M4.22 4.22l1.42 1.42m12.72 12.72 1.42 1.42M1 12h2m18 0h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42" stroke-linecap="round"/></svg>`,
      color: { bg: "#f0f0ff", border: "#6366f1", stroke: "#4f46e5" },
      description: "An independently deployable unit of functionality"
    },
    {
      typeId: "database",
      label: "Database",
      icon: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><ellipse cx="12" cy="5.5" rx="8" ry="2.5"/><path d="M4 5.5v13c0 1.38 3.58 2.5 8 2.5s8-1.12 8-2.5v-13"/></svg>`,
      color: { bg: "#f0f0ff", border: "#6366f1", stroke: "#4f46e5" },
      description: "A persistent data store"
    },
    {
      typeId: "network",
      label: "Network",
      icon: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M6.5 19c-2.5 0-4.5-2-4.5-4.5 0-2.2 1.6-4.1 3.7-4.4C5.9 7.3 8.2 5 11 5c2.4 0 4.5 1.6 5.3 3.8.4-.2.8-.3 1.2-.3 1.9 0 3.5 1.6 3.5 3.5s-1.6 3.5-3.5 3.5H6.5Z" stroke-linejoin="round"/></svg>`,
      color: { bg: "#f0f0ff", border: "#6366f1", stroke: "#4f46e5" },
      description: "A network boundary or zone"
    },
    {
      typeId: "webclient",
      label: "Web Client",
      icon: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="3" width="20" height="18" rx="2"/><path d="M2 8h20"/><circle cx="5.5" cy="5.5" r="1" fill="currentColor" stroke="none"/><circle cx="8.5" cy="5.5" r="1" fill="currentColor" stroke="none"/></svg>`,
      color: { bg: "#f0f0ff", border: "#6366f1", stroke: "#4f46e5" },
      description: "A browser-based frontend client"
    },
    {
      typeId: "ecosystem",
      label: "Ecosystem",
      icon: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M12 2l8.5 5v10L12 22l-8.5-5V7L12 2Z" stroke-linejoin="round"/></svg>`,
      color: { bg: "#f0f0ff", border: "#6366f1", stroke: "#4f46e5" },
      description: "A logical grouping of systems and services"
    },
    {
      typeId: "ldap",
      label: "LDAP",
      icon: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M12 2l8 3.5V11c0 5-3.5 9.7-8 11-4.5-1.3-8-6-8-11V5.5L12 2Z" stroke-linejoin="round"/><circle cx="12" cy="10" r="2" stroke-width="1.2"/><path d="M12 12v4M12 14h2" stroke-width="1.2" stroke-linecap="round"/></svg>`,
      color: { bg: "#f0f0ff", border: "#6366f1", stroke: "#4f46e5" },
      description: "An LDAP directory service for identity management"
    },
    {
      typeId: "data-asset",
      label: "Data Asset",
      icon: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M6 2h9l5 5v15H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z" stroke-linejoin="round"/><path d="M15 2v5h5"/><path d="M8 10h8M8 13h8M8 16h5" stroke-width="1.2" stroke-linecap="round"/></svg>`,
      color: { bg: "#f0f0ff", border: "#6366f1", stroke: "#4f46e5" },
      description: "A named data asset or data flow in the architecture"
    }
  ]
};

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/packs/icons/aws.ts
var awsIcons = {
  lambda: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M2 13L6 3l2.5 5L11 3l3 10" stroke-linecap="round" stroke-linejoin="round"/><path d="M5 9.5h5" stroke-linecap="round"/></svg>`,
  s3: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M8 2L14 5v6L8 14L2 11V5L8 2Z" stroke-linejoin="round"/><ellipse cx="8" cy="5" rx="3" ry="1.2"/><path d="M5 5v6M11 5v6" stroke-linecap="round"/></svg>`,
  dynamodb: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><ellipse cx="8" cy="4" rx="5" ry="1.8"/><path d="M3 4v8c0 1 2.2 1.8 5 1.8s5-.8 5-1.8V4"/><path d="M3 8c0 1 2.2 1.8 5 1.8s5-.8 5-1.8"/></svg>`,
  ecs: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="2" width="5" height="5" rx="1"/><rect x="9" y="2" width="5" height="5" rx="1"/><rect x="2" y="9" width="5" height="5" rx="1"/><rect x="9" y="9" width="5" height="5" rx="1"/></svg>`,
  eks: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><polygon points="8,2 14,5.5 14,10.5 8,14 2,10.5 2,5.5" stroke-linejoin="round"/><circle cx="8" cy="8" r="2.5"/><path d="M8 2v3.5M8 10.5V14M2 5.5l3 2M11 8.5l3 2M14 5.5l-3 2M5 8.5l-3 2"/></svg>`,
  sqs: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="1" y="4" width="14" height="8" rx="1.5"/><path d="M4 8h2M7 8h2M10 8h2" stroke-linecap="round"/><path d="M13 4V3a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v1"/></svg>`,
  sns: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="8" cy="8" r="3"/><path d="M8 5V2M11 6l2-2M12 9l2 1M8 11v3M5 10l-2 2M4 7L2 6" stroke-linecap="round"/></svg>`,
  "api-gateway": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="1" y="5" width="14" height="6" rx="1.5"/><path d="M5 8h6M3 8v0M13 8v0" stroke-linecap="round"/><path d="M7 5V3M9 5V3M7 11v2M9 11v2" stroke-linecap="round"/></svg>`,
  rds: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><ellipse cx="8" cy="5" rx="5" ry="2"/><path d="M3 5v6c0 1.1 2.24 2 5 2s5-.9 5-2V5"/><path d="M3 8c0 1.1 2.24 2 5 2s5-.9 5-2"/></svg>`,
  aurora: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><ellipse cx="8" cy="5" rx="5" ry="2"/><path d="M3 5v6c0 1.1 2.24 2 5 2s5-.9 5-2V5"/><path d="M3 8c0 1.1 2.24 2 5 2s5-.9 5-2"/><path d="M6 6.5l1.5 1.5L10 5.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  cloudfront: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="8" cy="8" r="6"/><ellipse cx="8" cy="8" rx="2.5" ry="6"/><path d="M2 8h12M3 5h10M3 11h10" stroke-linecap="round"/></svg>`,
  route53: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="8" cy="8" r="6"/><path d="M5 3.5Q8 6 8 8t-3 4.5M11 3.5Q8 6 8 8t3 4.5" stroke-linecap="round"/><path d="M2 8h12" stroke-linecap="round"/></svg>`,
  iam: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="8" cy="5" r="2.5"/><path d="M3 14c0-3 2.2-5 5-5s5 2 5 5" stroke-linecap="round"/><path d="M8 9v3M6.5 11.5h3" stroke-linecap="round"/></svg>`,
  vpc: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-dasharray="4 2"><rect x="2" y="2" width="12" height="12" rx="2"/></svg>`,
  ec2: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="3" y="3" width="10" height="10" rx="1.5"/><path d="M1 6h2M1 10h2M13 6h2M13 10h2M6 1v2M10 1v2M6 13v2M10 13v2" stroke-linecap="round"/></svg>`,
  fargate: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="3" y="3" width="10" height="10" rx="1.5"/><path d="M6 6h4M6 8h4M6 10h2" stroke-linecap="round"/><circle cx="12" cy="4" r="1.5" fill="currentColor" stroke="none"/></svg>`,
  eventbridge: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M2 8h3l2-4 2 8 2-4h3" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  "step-functions": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="2" width="5" height="3" rx="0.8"/><rect x="9" y="6" width="5" height="3" rx="0.8"/><rect x="2" y="10" width="5" height="3" rx="0.8"/><path d="M4.5 5l4.5 1M11.5 9l-4.5 1" stroke-linecap="round"/></svg>`,
  cognito: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="8" cy="5.5" r="2.5"/><path d="M4 14c0-2.2 1.8-4 4-4s4 1.8 4 4"/><circle cx="3" cy="5.5" r="1.5"/><path d="M1 11.5c0-1.5 1-2.5 2-2.5"/><circle cx="13" cy="5.5" r="1.5"/><path d="M15 11.5c0-1.5-1-2.5-2-2.5"/></svg>`,
  elasticache: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><ellipse cx="8" cy="5" rx="5" ry="2"/><path d="M3 5v6c0 1.1 2.24 2 5 2s5-.9 5-2V5"/><path d="M6 8l1.5 1.5L11 7" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  kinesis: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M2 4l4 4-4 4M6 8h8" stroke-linecap="round" stroke-linejoin="round"/><circle cx="14" cy="8" r="1.5"/></svg>`,
  redshift: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><ellipse cx="8" cy="4.5" rx="5" ry="2"/><path d="M3 4.5v7c0 1.1 2.24 2 5 2s5-.9 5-2v-7"/><path d="M3 8c0 1.1 2.24 2 5 2s5-.9 5-2"/><path d="M6 6h4" stroke-linecap="round"/></svg>`,
  sagemaker: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="5" width="12" height="7" rx="1.5"/><path d="M5 5V3.5a3 3 0 0 1 6 0V5"/><circle cx="8" cy="8.5" r="1.5"/></svg>`,
  glue: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="4" cy="8" r="2"/><circle cx="12" cy="8" r="2"/><path d="M6 8h4"/><path d="M4 6V3M4 11v3M12 6V3M12 11v3" stroke-linecap="round"/></svg>`,
  "secrets-manager": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="3" y="7" width="10" height="7" rx="1.5"/><path d="M5 7V5a3 3 0 0 1 6 0v2"/><circle cx="8" cy="10.5" r="1.2"/><path d="M8 11.7v1.3" stroke-linecap="round"/></svg>`,
  cloudwatch: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="8" cy="8" r="5.5"/><path d="M8 4v4l3 1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  waf: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M8 2L14 4.5V9C14 12 11.5 14.5 8 15 4.5 14.5 2 12 2 9V4.5L8 2Z" stroke-linejoin="round"/><path d="M5.5 8l2 2 3.5-3.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  kms: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="6" cy="7" r="3"/><path d="M8.5 9.5l5 5" stroke-linecap="round"/><path d="M11 12l1.5-1.5M13 10.5l1-1" stroke-linecap="round"/></svg>`,
  elb: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="8" cy="8" r="2.5"/><path d="M1 8h4.5M10.5 8H15"/><path d="M8 1v4.5M8 10.5V15"/><path d="M3 3l3.2 3.2M9.8 9.8l3.2 3.2M3 13l3.2-3.2M9.8 6.2L13 3" stroke-linecap="round"/></svg>`,
  efs: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M2 6h12v4H2z" rx="1"/><path d="M5 6V4M8 6V4M11 6V4M5 10v2M8 10v2M11 10v2" stroke-linecap="round"/><path d="M2 8h12" stroke-linecap="round"/></svg>`,
  subnet: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="2" width="12" height="12" rx="1.5" stroke-dasharray="3 1.5"/><path d="M2 6h12M2 10h12" stroke-dasharray="2 1.5"/></svg>`,
  "internet-gateway": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="8" cy="8" r="5.5"/><path d="M8 2.5v11M2.5 8h11" stroke-linecap="round"/><path d="M4 4l8 8M12 4l-8 8" stroke-linecap="round" opacity="0.4"/></svg>`,
  "nat-gateway": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="4" width="12" height="8" rx="1.5"/><path d="M5 8h3l-1.5-2M8 8l1.5 2H6" stroke-linecap="round" stroke-linejoin="round"/><path d="M11 6v4" stroke-linecap="round"/></svg>`,
  "route-table": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="2" width="12" height="12" rx="1.5"/><path d="M2 5.5h12M2 9h12M6 5.5v8.5" stroke-linecap="round"/></svg>`
};

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/packs/definitions/aws.ts
var compute = { bg: "#fff3e0", border: "#ec7211", stroke: "#d45b07", badge: "[AWS]" };
var storage = { bg: "#e8f5e9", border: "#3f8624", stroke: "#2d6a1a", badge: "[AWS]" };
var database = { bg: "#e3f2fd", border: "#2e73b8", stroke: "#1a5a9e", badge: "[AWS]" };
var networking = { bg: "#f3e5f5", border: "#8c4fff", stroke: "#6b3bbf", badge: "[AWS]" };
var security = { bg: "#fce4ec", border: "#dd344c", stroke: "#b22a3e", badge: "[AWS]" };
var appIntegration = { bg: "#fce4ec", border: "#e7157b", stroke: "#c01067", badge: "[AWS]" };
var analytics = { bg: "#e3f2fd", border: "#4464e3", stroke: "#2f4cc7", badge: "[AWS]" };
var ml = { bg: "#e8f5e9", border: "#01a88d", stroke: "#008070", badge: "[AWS]" };
var mgmt = { bg: "#fce4ec", border: "#e7157b", stroke: "#c01067", badge: "[AWS]" };
var awsDefault = { bg: "#fff3e0", border: "#ff9900", stroke: "#e67e00", badge: "[AWS]" };
function node(typeId, label, iconKey, description, color = compute, isContainer = false) {
  return {
    typeId,
    label,
    icon: awsIcons[iconKey] ?? awsIcons["ec2"],
    color,
    description,
    ...isContainer ? { isContainer: true } : {}
  };
}
var awsPack = {
  id: "aws",
  label: "AWS",
  version: "1.0.0",
  color: awsDefault,
  nodes: [
    // Compute
    node("aws:lambda", "Lambda", "lambda", "Serverless function compute service", compute),
    node("aws:ec2", "EC2", "ec2", "Elastic Compute Cloud virtual machine service", compute),
    node("aws:ecs", "ECS", "ecs", "Elastic Container Service for Docker workloads", compute),
    node("aws:eks", "EKS", "eks", "Managed Kubernetes service", compute),
    node("aws:fargate", "Fargate", "fargate", "Serverless compute engine for containers", compute),
    // Storage
    node("aws:s3", "S3", "s3", "Scalable object storage service", storage),
    node("aws:efs", "EFS", "efs", "Elastic File System for shared network storage", storage),
    // Database
    node("aws:dynamodb", "DynamoDB", "dynamodb", "Managed NoSQL database service", database),
    node("aws:rds", "RDS", "rds", "Relational Database Service for managed SQL databases", database),
    node("aws:aurora", "Aurora", "aurora", "High-performance managed relational database", database),
    node("aws:elasticache", "ElastiCache", "elasticache", "Managed in-memory caching service (Redis/Memcached)", database),
    node("aws:redshift", "Redshift", "redshift", "Managed petabyte-scale data warehouse", database),
    // Networking & CDN
    node("aws:vpc", "VPC", "vpc", "Virtual Private Cloud network isolation", networking, true),
    node("aws:subnet", "Subnet", "subnet", "VPC subnet (public or private)", networking, true),
    node("aws:internet-gateway", "Internet Gateway", "internet-gateway", "VPC internet gateway for public access", networking),
    node("aws:nat-gateway", "NAT Gateway", "nat-gateway", "Network address translation for private subnets", networking),
    node("aws:route-table", "Route Table", "route-table", "VPC route table for network routing", networking),
    node("aws:cloudfront", "CloudFront", "cloudfront", "Content Delivery Network service", networking),
    node("aws:route53", "Route 53", "route53", "Scalable DNS and domain registration service", networking),
    node("aws:elb", "ELB", "elb", "Elastic Load Balancer for traffic distribution", networking),
    node("aws:api-gateway", "API Gateway", "api-gateway", "Managed API Gateway for REST and WebSocket APIs", networking),
    // Security & Identity
    node("aws:iam", "IAM", "iam", "Identity and Access Management for AWS resources", security),
    node("aws:cognito", "Cognito", "cognito", "User authentication and identity management", security),
    node("aws:waf", "WAF", "waf", "Web Application Firewall for traffic filtering", security),
    node("aws:kms", "KMS", "kms", "Key Management Service for encryption keys", security),
    node("aws:secrets-manager", "Secrets Manager", "secrets-manager", "Managed service for storing application secrets", security),
    // App Integration
    node("aws:sqs", "SQS", "sqs", "Simple Queue Service for message queuing", appIntegration),
    node("aws:sns", "SNS", "sns", "Simple Notification Service for pub/sub messaging", appIntegration),
    node("aws:eventbridge", "EventBridge", "eventbridge", "Serverless event bus for application integration", appIntegration),
    node("aws:step-functions", "Step Functions", "step-functions", "Serverless workflow orchestration service", appIntegration),
    // Analytics
    node("aws:kinesis", "Kinesis", "kinesis", "Real-time data streaming and processing", analytics),
    node("aws:glue", "Glue", "glue", "Serverless ETL and data integration service", analytics),
    // ML
    node("aws:sagemaker", "SageMaker", "sagemaker", "Managed machine learning platform", ml),
    // Management
    node("aws:cloudwatch", "CloudWatch", "cloudwatch", "Monitoring and observability service", mgmt)
  ]
};

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/packs/icons/gcp.ts
var gcpIcons = {
  "cloud-run": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M4 8l4-5 4 5-4 5-4-5Z" stroke-linejoin="round"/><path d="M8 3v10" stroke-linecap="round"/></svg>`,
  "cloud-functions": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M4 13L7 3l2.5 5L12 3l-1 10" stroke-linecap="round" stroke-linejoin="round"/><path d="M5.5 9.5h5" stroke-linecap="round"/></svg>`,
  gke: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><polygon points="8,2 14,5.5 14,10.5 8,14 2,10.5 2,5.5" stroke-linejoin="round"/><circle cx="8" cy="8" r="2.5"/><path d="M8 2v3.5M8 10.5V14M2 5.5l3 2M11 8.5l3 2M14 5.5l-3 2M5 8.5l-3 2"/></svg>`,
  "cloud-sql": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><ellipse cx="8" cy="5" rx="5" ry="2"/><path d="M3 5v6c0 1.1 2.24 2 5 2s5-.9 5-2V5"/><path d="M3 8c0 1.1 2.24 2 5 2s5-.9 5-2"/></svg>`,
  bigquery: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5l3.5 3.5" stroke-linecap="round" stroke-width="1.8"/><path d="M5 7h4M7 5v4" stroke-linecap="round"/></svg>`,
  "pub-sub": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="8" cy="8" r="3"/><path d="M8 5V2M11 6l2-2M12 9l2 1M8 11v3M5 10l-2 2M4 7L2 6" stroke-linecap="round"/></svg>`,
  "cloud-storage": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M8 2L14 5v6L8 14L2 11V5L8 2Z" stroke-linejoin="round"/><ellipse cx="8" cy="5" rx="3" ry="1.2"/><path d="M5 5v6M11 5v6" stroke-linecap="round"/></svg>`,
  firestore: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M4 2h8v12H4Z" rx="1"/><path d="M6 5h4M6 7.5h4M6 10h3" stroke-linecap="round"/></svg>`,
  spanner: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="8" cy="8" r="5.5"/><circle cx="8" cy="8" r="2"/><path d="M8 2.5v3M8 10.5v3M2.5 8h3M10.5 8h3" stroke-linecap="round"/></svg>`,
  "cloud-cdn": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="8" cy="8" r="6"/><ellipse cx="8" cy="8" rx="2.5" ry="6"/><path d="M2 8h12M3 5h10M3 11h10" stroke-linecap="round"/></svg>`,
  "cloud-dns": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="8" cy="8" r="6"/><path d="M5 3.5Q8 6 8 8t-3 4.5M11 3.5Q8 6 8 8t3 4.5" stroke-linecap="round"/><path d="M2 8h12" stroke-linecap="round"/></svg>`,
  "cloud-armor": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M8 2L14 4.5V9C14 12 11.5 14.5 8 15 4.5 14.5 2 12 2 9V4.5L8 2Z" stroke-linejoin="round"/><path d="M5.5 8.5l2 2 4-4" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  "vertex-ai": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="5" width="12" height="7" rx="1.5"/><path d="M5 5V3.5a3 3 0 0 1 6 0V5"/><circle cx="8" cy="8.5" r="1.5"/><path d="M5 8.5h1.5M10.5 8.5H12" stroke-linecap="round"/></svg>`,
  "cloud-endpoints": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="1" y="5" width="14" height="6" rx="1.5"/><path d="M5 8h6M3 8v0M13 8v0" stroke-linecap="round"/><path d="M7 5V3M9 5V3M7 11v2M9 11v2" stroke-linecap="round"/></svg>`,
  memorystore: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><ellipse cx="8" cy="5" rx="5" ry="2"/><path d="M3 5v6c0 1.1 2.24 2 5 2s5-.9 5-2V5"/><path d="M6 8l1.5 1.5L11 7" stroke-linecap="round" stroke-linejoin="round"/></svg>`
};

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/packs/definitions/gcp.ts
var gcpColor = {
  bg: "#f0f9f4",
  border: "#34a853",
  stroke: "#1e8e3e",
  badge: "[GCP]"
};
function node2(typeId, label, iconKey, description) {
  return {
    typeId,
    label,
    icon: gcpIcons[iconKey] ?? gcpIcons["cloud-run"],
    color: gcpColor,
    description
  };
}
var gcpPack = {
  id: "gcp",
  label: "GCP",
  version: "1.0.0",
  color: gcpColor,
  nodes: [
    node2("gcp:cloud-run", "Cloud Run", "cloud-run", "Fully managed serverless container platform"),
    node2("gcp:cloud-functions", "Cloud Functions", "cloud-functions", "Event-driven serverless function execution"),
    node2("gcp:gke", "GKE", "gke", "Google Kubernetes Engine managed cluster"),
    node2("gcp:cloud-sql", "Cloud SQL", "cloud-sql", "Fully managed relational database service"),
    node2("gcp:bigquery", "BigQuery", "bigquery", "Serverless multi-petabyte data warehouse"),
    node2("gcp:pub-sub", "Pub/Sub", "pub-sub", "Asynchronous messaging and event streaming"),
    node2("gcp:cloud-storage", "Cloud Storage", "cloud-storage", "Scalable unified object storage"),
    node2("gcp:firestore", "Firestore", "firestore", "Serverless NoSQL document database"),
    node2("gcp:spanner", "Spanner", "spanner", "Globally distributed strongly consistent database"),
    node2("gcp:cloud-cdn", "Cloud CDN", "cloud-cdn", "Content delivery network for fast content serving"),
    node2("gcp:cloud-dns", "Cloud DNS", "cloud-dns", "Scalable reliable Domain Name System service"),
    node2("gcp:cloud-armor", "Cloud Armor", "cloud-armor", "DDoS protection and web application firewall"),
    node2("gcp:vertex-ai", "Vertex AI", "vertex-ai", "Unified AI platform for ML model training and serving"),
    node2("gcp:cloud-endpoints", "Cloud Endpoints", "cloud-endpoints", "API management and gateway service"),
    node2("gcp:memorystore", "Memorystore", "memorystore", "Managed in-memory data store for Redis/Memcached")
  ]
};

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/packs/icons/azure.ts
var azureIcons = {
  functions: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M3 13L6 3l2.5 5L11 3l-1 10" stroke-linecap="round" stroke-linejoin="round"/><path d="M4.5 9.5h6" stroke-linecap="round"/></svg>`,
  "app-service": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M2 7h12"/><path d="M5 5h0.1M7 5h0.1M9 5h0.1" stroke-linecap="round" stroke-width="1.5"/></svg>`,
  aks: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><polygon points="8,2 14,5.5 14,10.5 8,14 2,10.5 2,5.5" stroke-linejoin="round"/><circle cx="8" cy="8" r="2"/></svg>`,
  "sql-database": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><ellipse cx="8" cy="5" rx="5" ry="2"/><path d="M3 5v6c0 1.1 2.24 2 5 2s5-.9 5-2V5"/><path d="M3 8c0 1.1 2.24 2 5 2s5-.9 5-2"/></svg>`,
  "cosmos-db": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="8" cy="8" r="5.5"/><ellipse cx="8" cy="8" rx="2.5" ry="5.5"/><path d="M2.5 8h11" stroke-linecap="round"/></svg>`,
  "service-bus": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="1" y="4" width="14" height="8" rx="1.5"/><path d="M4 8h2M7 8h2M10 8h2" stroke-linecap="round"/><path d="M13 4V3a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v1"/></svg>`,
  "blob-storage": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M8 2L14 5v6L8 14L2 11V5L8 2Z" stroke-linejoin="round"/><circle cx="8" cy="8" r="2.5"/></svg>`,
  "front-door": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M1 8h7M4 5l4 3-4 3" stroke-linecap="round" stroke-linejoin="round"/><circle cx="8" cy="8" r="5.5"/></svg>`,
  "api-management": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="1" y="5" width="14" height="6" rx="1.5"/><path d="M5 8h6" stroke-linecap="round"/><path d="M7 5V3M9 5V3M7 11v2M9 11v2" stroke-linecap="round"/></svg>`,
  "key-vault": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="3" y="7.5" width="10" height="6.5" rx="1.5"/><path d="M5.5 7.5V5.5a2.5 2.5 0 0 1 5 0v2"/><circle cx="8" cy="10.5" r="1.2"/><path d="M8 11.7v1.3" stroke-linecap="round"/></svg>`,
  "active-directory": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="8" cy="5.5" r="2.5"/><path d="M4 14c0-2.2 1.8-4 4-4s4 1.8 4 4" stroke-linecap="round"/><circle cx="3" cy="5.5" r="1.5"/><path d="M1 11.5c0-1.5 1-2.5 2-2.5"/></svg>`,
  "cognitive-services": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="4" width="12" height="8" rx="2"/><path d="M5 7h2M9 7h2M5 9.5h6" stroke-linecap="round"/><path d="M8 4V2.5" stroke-linecap="round"/></svg>`,
  "event-hub": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M2 4l4 4-4 4M6 8h8" stroke-linecap="round" stroke-linejoin="round"/><circle cx="14" cy="8" r="1.5"/></svg>`,
  "redis-cache": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><ellipse cx="8" cy="5" rx="5" ry="2"/><path d="M3 5v6c0 1.1 2.24 2 5 2s5-.9 5-2V5"/><path d="M5.5 8.5l1 1 2.5-3" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  "container-instances": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="2" width="5" height="5" rx="1"/><rect x="9" y="2" width="5" height="5" rx="1"/><rect x="2" y="9" width="5" height="5" rx="1"/><rect x="9" y="9" width="5" height="5" rx="1"/></svg>`
};

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/packs/definitions/azure.ts
var azureColor = {
  bg: "#f0f5ff",
  border: "#0078d4",
  stroke: "#005a9e",
  badge: "[Azure]"
};
function node3(typeId, label, iconKey, description) {
  return {
    typeId,
    label,
    icon: azureIcons[iconKey] ?? azureIcons["functions"],
    color: azureColor,
    description
  };
}
var azurePack = {
  id: "azure",
  label: "Azure",
  version: "1.0.0",
  color: azureColor,
  nodes: [
    node3("azure:functions", "Functions", "functions", "Serverless event-driven compute service"),
    node3("azure:app-service", "App Service", "app-service", "Fully managed platform for web applications"),
    node3("azure:aks", "AKS", "aks", "Azure Kubernetes Service managed cluster"),
    node3("azure:sql-database", "SQL Database", "sql-database", "Fully managed relational database as a service"),
    node3("azure:cosmos-db", "Cosmos DB", "cosmos-db", "Globally distributed multi-model NoSQL database"),
    node3("azure:service-bus", "Service Bus", "service-bus", "Enterprise message broker with queues and topics"),
    node3("azure:blob-storage", "Blob Storage", "blob-storage", "Massively scalable object storage for unstructured data"),
    node3("azure:front-door", "Front Door", "front-door", "Global CDN and application delivery network"),
    node3("azure:api-management", "API Management", "api-management", "Full lifecycle API management platform"),
    node3("azure:key-vault", "Key Vault", "key-vault", "Managed secrets and cryptographic key storage"),
    node3("azure:active-directory", "Active Directory", "active-directory", "Cloud identity and access management"),
    node3("azure:cognitive-services", "Cognitive Services", "cognitive-services", "AI APIs for vision, speech, language, and decision"),
    node3("azure:event-hub", "Event Hub", "event-hub", "Big data streaming platform and event ingestion"),
    node3("azure:redis-cache", "Redis Cache", "redis-cache", "Managed Redis in-memory data store"),
    node3("azure:container-instances", "Container Instances", "container-instances", "On-demand serverless container execution")
  ]
};

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/packs/icons/k8s.ts
var k8sIcons = {
  pod: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><ellipse cx="8" cy="8" rx="5.5" ry="4"/><circle cx="8" cy="8" r="2"/></svg>`,
  deployment: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="5" width="5" height="4" rx="1"/><rect x="9" y="5" width="5" height="4" rx="1"/><path d="M7 7h2" stroke-linecap="round"/><path d="M4.5 3v2M11.5 3v2M4.5 9v2M11.5 9v2" stroke-linecap="round"/></svg>`,
  statefulset: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="3" y="3" width="4" height="4" rx="1"/><rect x="9" y="3" width="4" height="4" rx="1"/><rect x="3" y="9" width="4" height="4" rx="1"/><rect x="9" y="9" width="4" height="4" rx="1"/><path d="M7 5h2M5 7v2M9 7v2M7 11h2" stroke-linecap="round"/></svg>`,
  daemonset: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><ellipse cx="8" cy="8" rx="5.5" ry="4"/><path d="M5 8h6M8 5v6" stroke-linecap="round"/></svg>`,
  job: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="4" width="12" height="8" rx="1.5"/><path d="M5 8l2 2 4-4" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  cronjob: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="8" cy="8" r="5.5"/><path d="M8 4v4l2.5 1.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M2 4l1.5 1.5" stroke-linecap="round"/></svg>`,
  service: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="8" cy="8" r="5.5"/><path d="M8 4v8M5 5.5l6 5M11 5.5l-6 5" stroke-linecap="round"/></svg>`,
  ingress: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M1 8h7M4 5l4 3-4 3" stroke-linecap="round" stroke-linejoin="round"/><rect x="9" y="4" width="6" height="8" rx="1.5"/><path d="M11 7h2M11 9h2" stroke-linecap="round"/></svg>`,
  configmap: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M5 6h6M5 8h4M5 10h5" stroke-linecap="round"/></svg>`,
  secret: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="3" y="7.5" width="10" height="6.5" rx="1.5"/><path d="M5.5 7.5V5.5a2.5 2.5 0 0 1 5 0v2"/><circle cx="8" cy="10.5" r="1"/><path d="M8 11.5v1" stroke-linecap="round"/></svg>`,
  "persistent-volume": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="4" width="12" height="8" rx="2"/><circle cx="8" cy="8" r="2.5"/><path d="M5 4V2.5M11 4V2.5M5 12v1.5M11 12v1.5" stroke-linecap="round"/></svg>`,
  pvc: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="4" width="12" height="8" rx="2"/><path d="M6 8h4M8 6v4" stroke-linecap="round"/></svg>`,
  namespace: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-dasharray="3 2"><rect x="1.5" y="1.5" width="13" height="13" rx="2.5"/></svg>`,
  hpa: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="6" width="3" height="4" rx="0.8"/><rect x="6.5" y="4" width="3" height="8" rx="0.8"/><rect x="11" y="2" width="3" height="12" rx="0.8"/><path d="M1 13.5h14" stroke-linecap="round"/></svg>`
};

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/packs/definitions/kubernetes.ts
var k8sColor = {
  bg: "#f0f4ff",
  border: "#326ce5",
  stroke: "#2054c8",
  badge: "[K8s]"
};
function node4(typeId, label, iconKey, description, isContainer = false) {
  return {
    typeId,
    label,
    icon: k8sIcons[iconKey] ?? k8sIcons["pod"],
    color: k8sColor,
    description,
    ...isContainer ? { isContainer: true } : {}
  };
}
var kubernetesPack = {
  id: "k8s",
  label: "Kubernetes",
  version: "1.0.0",
  color: k8sColor,
  nodes: [
    node4("k8s:pod", "Pod", "pod", "The smallest deployable unit in Kubernetes"),
    node4("k8s:deployment", "Deployment", "deployment", "Manages a set of identical pods with rolling updates"),
    node4("k8s:statefulset", "StatefulSet", "statefulset", "Manages stateful applications with stable storage"),
    node4("k8s:daemonset", "DaemonSet", "daemonset", "Ensures a pod copy runs on each cluster node"),
    node4("k8s:job", "Job", "job", "Runs pods to completion for batch workloads"),
    node4("k8s:cronjob", "CronJob", "cronjob", "Schedules jobs on a recurring time basis"),
    node4("k8s:service", "Service", "service", "Exposes a set of pods as a stable network endpoint"),
    node4("k8s:ingress", "Ingress", "ingress", "Manages external HTTP/S access to cluster services"),
    node4("k8s:configmap", "ConfigMap", "configmap", "Stores non-sensitive configuration data"),
    node4("k8s:secret", "Secret", "secret", "Stores sensitive configuration such as credentials"),
    node4("k8s:persistent-volume", "Persistent Volume", "persistent-volume", "Cluster-wide storage resource provisioning"),
    node4("k8s:pvc", "PVC", "pvc", "Persistent Volume Claim \u2014 a pod request for storage"),
    node4("k8s:namespace", "Namespace", "namespace", "Virtual cluster partition for resource isolation", true),
    node4("k8s:hpa", "HPA", "hpa", "Horizontal Pod Autoscaler \u2014 scales pods based on load")
  ]
};

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/packs/icons/ai.ts
var aiIcons = {
  llm: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="4" width="12" height="8" rx="2"/><path d="M5 7h2M9 7h2M5 9.5h6" stroke-linecap="round"/></svg>`,
  agent: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="8" cy="6" r="3"/><path d="M3 14c0-2.8 2.2-5 5-5s5 2.2 5 5" stroke-linecap="round"/><path d="M8 9v2" stroke-linecap="round"/><path d="M6 12h4" stroke-linecap="round"/></svg>`,
  orchestrator: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="8" cy="8" r="2.5"/><path d="M8 2v3.5M8 10.5V14M2 8h3.5M10.5 8H14" stroke-linecap="round"/><circle cx="8" cy="2" r="1.2"/><circle cx="8" cy="14" r="1.2"/><circle cx="2" cy="8" r="1.2"/><circle cx="14" cy="8" r="1.2"/></svg>`,
  "vector-store": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><ellipse cx="8" cy="5" rx="5" ry="2"/><path d="M3 5v6c0 1.1 2.24 2 5 2s5-.9 5-2V5"/><path d="M5 8l1 1 2-3" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  tool: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M9.5 2C8 2 6.5 3 6.5 4.5c0 .5.2 1 .5 1.4L3 10l1 3 3-1 4-4c.4.3.9.5 1.4.5 1.5 0 2.5-1.5 2.5-3 0-.5-.1-1-.3-1.3L13 5.5l-1.5 1.5L10 5.5 11.5 4l-1.3-1.7C10 2.1 9.7 2 9.5 2Z" stroke-linejoin="round"/></svg>`,
  memory: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="4" width="12" height="8" rx="1.5"/><path d="M5 4V2.5M8 4V2.5M11 4V2.5M5 12v1.5M8 12v1.5M11 12v1.5" stroke-linecap="round"/><path d="M2 7h12M2 9h12" stroke-linecap="round"/></svg>`,
  guardrail: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M8 2L14 4.5V9C14 12 11.5 14.5 8 15 4.5 14.5 2 12 2 9V4.5L8 2Z" stroke-linejoin="round"/><path d="M5.5 8.5l2 2 4-4" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  "embedding-model": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="5" width="12" height="6" rx="1.5"/><path d="M5 8h2M9 8h2" stroke-linecap="round"/><path d="M7 5V3M9 5V3M7 11v2M9 11v2" stroke-linecap="round"/></svg>`,
  "rag-pipeline": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="1" y="6" width="4" height="4" rx="1"/><rect x="6" y="6" width="4" height="4" rx="1"/><rect x="11" y="6" width="4" height="4" rx="1"/><path d="M5 8h1M10 8h1" stroke-linecap="round"/></svg>`,
  "prompt-template": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M5 6h6M5 8h4M5 10h5" stroke-linecap="round"/><path d="M10 3V1.5M10 13v1.5" stroke-linecap="round"/></svg>`,
  "api-gateway": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="1" y="5" width="14" height="6" rx="1.5"/><path d="M5 8h6M3 8v0M13 8v0" stroke-linecap="round"/><path d="M7 5V3M9 5V3M7 11v2M9 11v2" stroke-linecap="round"/></svg>`,
  "human-in-the-loop": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="8" cy="5" r="2.5"/><path d="M4 14c0-2.2 1.8-4 4-4s4 1.8 4 4" stroke-linecap="round"/><path d="M1 8h3M12 8h3" stroke-linecap="round"/><path d="M2 10l2-2-2-2M14 10l-2-2 2-2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  "knowledge-base": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M3 3h10v10H3Z" rx="1"/><path d="M6 3v10M3 6h10M3 9h10" stroke-linecap="round"/></svg>`,
  "eval-monitor": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="8" cy="8" r="5.5"/><path d="M5 8l2 2 4-4" stroke-linecap="round" stroke-linejoin="round"/><path d="M8 2.5v1M8 12.5v1M2.5 8h1M12.5 8h1" stroke-linecap="round"/></svg>`,
  "mcp-server": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="3" width="9" height="4" rx="1"/><rect x="2" y="9" width="9" height="4" rx="1"/><circle cx="4" cy="5" r="0.6" fill="currentColor" stroke="none"/><circle cx="4" cy="11" r="0.6" fill="currentColor" stroke="none"/><path d="M11 5h2.5M11 11h2.5M13.5 5v6" stroke-linecap="round"/></svg>`,
  observability: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M2 11l3-4 3 2 3-5 3 4" stroke-linecap="round" stroke-linejoin="round"/><circle cx="5" cy="7" r="0.8" fill="currentColor" stroke="none"/><circle cx="8" cy="9" r="0.8" fill="currentColor" stroke="none"/><circle cx="11" cy="4" r="0.8" fill="currentColor" stroke="none"/><path d="M2 13.5h12" stroke-linecap="round"/></svg>`
};

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/packs/definitions/ai.ts
var aiColor = {
  bg: "#f5f0ff",
  border: "#8b5cf6",
  stroke: "#7c3aed",
  badge: "[AI]"
};
function node5(typeId, label, iconKey, description) {
  return {
    typeId,
    label,
    icon: aiIcons[iconKey] ?? aiIcons["llm"],
    color: aiColor,
    description
  };
}
var aiPack = {
  id: "ai",
  label: "AI / Agentic",
  version: "1.0.0",
  color: aiColor,
  nodes: [
    node5("ai:llm", "LLM", "llm", "Large Language Model inference endpoint"),
    node5("ai:agent", "Agent", "agent", "An autonomous AI agent that takes actions"),
    node5("ai:orchestrator", "Orchestrator", "orchestrator", "Coordinates multiple agents or pipeline steps"),
    node5("ai:vector-store", "Vector Store", "vector-store", "Stores and retrieves vector embeddings for semantic search"),
    node5("ai:tool", "Tool", "tool", "A callable function or API exposed to an AI agent"),
    node5("ai:memory", "Memory", "memory", "Persistent or working memory for agent context"),
    node5("ai:guardrail", "Guardrail", "guardrail", "Safety filter for validating agent inputs and outputs"),
    node5("ai:embedding-model", "Embedding Model", "embedding-model", "Converts text into vector embeddings"),
    node5("ai:rag-pipeline", "RAG Pipeline", "rag-pipeline", "Retrieval-Augmented Generation processing pipeline"),
    node5("ai:prompt-template", "Prompt Template", "prompt-template", "Reusable structured prompt with variable slots"),
    node5("ai:api-gateway", "API Gateway", "api-gateway", "Entry point gateway for AI API requests"),
    node5("ai:human-in-the-loop", "Human in the Loop", "human-in-the-loop", "Human review or approval step in an AI pipeline"),
    node5("ai:knowledge-base", "Knowledge Base", "knowledge-base", "Structured domain knowledge repository for AI"),
    node5("ai:eval-monitor", "Eval Monitor", "eval-monitor", "Evaluation and quality monitoring for AI outputs"),
    node5("ai:mcp-server", "MCP Server", "mcp-server", "Model Context Protocol server exposing tools and resources to AI agents"),
    node5("ai:observability", "Observability", "observability", "Telemetry, tracing, and metrics for AI workloads")
  ]
};

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/packs/icons/fluxnova.ts
var fluxnovaIcons = {
  engine: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="8" cy="8" r="2.5"/><path d="M8 2v2M8 12v2M2 8h2M12 8h2M3.5 3.5l1.5 1.5M11 11l1.5 1.5M3.5 12.5l1.5-1.5M11 5l1.5-1.5" stroke-linecap="round"/><path d="M8 5.5A2.5 2.5 0 0 1 10.5 8" stroke-linecap="round"/></svg>`,
  "rest-api": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="5" width="12" height="6" rx="1.5"/><path d="M5 8h2M9 8h2" stroke-linecap="round"/><path d="M7 5V3M9 5V3M7 11v2M9 11v2" stroke-linecap="round"/><path d="M5 6.5v3M11 6.5v3" stroke-linecap="round"/></svg>`,
  cockpit: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="8" cy="9" r="5.5"/><path d="M8 9L5.5 6.5" stroke-linecap="round"/><circle cx="8" cy="9" r="1"/><path d="M4 9h1M11 9h1M8 4v1" stroke-linecap="round"/><path d="M5.2 6.2l.7.7M10.8 6.2l-.7.7" stroke-linecap="round"/></svg>`,
  admin: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="7" cy="5" r="2.5"/><path d="M3 13c0-2 1.8-3.5 4-3.5" stroke-linecap="round"/><path d="M11 8.5L12.5 10 15 7.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="11.5" cy="11.5" r="2.5"/></svg>`,
  tasklist: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="3" y="2" width="10" height="12" rx="1.5"/><path d="M6 6l1.5 1.5L10 5" stroke-linecap="round" stroke-linejoin="round"/><path d="M6 9.5h4M6 11.5h3" stroke-linecap="round"/></svg>`,
  modeler: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="2" width="5" height="4" rx="1"/><rect x="9" y="2" width="5" height="4" rx="1"/><rect x="5" y="10" width="6" height="4" rx="1"/><path d="M4.5 6v2h7V6" stroke-linecap="round" stroke-linejoin="round"/><path d="M8 8v2" stroke-linecap="round"/></svg>`,
  "external-task-worker": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="3" width="8" height="10" rx="1.5"/><path d="M5 6h2M5 8.5h2" stroke-linecap="round"/><circle cx="6" cy="11" r="0.5" fill="currentColor"/><path d="M12 6l2 2-2 2" stroke-linecap="round" stroke-linejoin="round"/><path d="M14 8h-4" stroke-linecap="round"/></svg>`,
  "dmn-engine": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M8 2l5 4v4l-5 4L3 10V6L8 2Z" stroke-linejoin="round"/><path d="M5.5 8l2 2 3-3" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  "process-db": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><ellipse cx="8" cy="5" rx="5" ry="2"/><path d="M3 5v6c0 1.1 2.24 2 5 2s5-.9 5-2V5"/><path d="M3 8c0 1.1 2.24 2 5 2s5-.9 5-2" stroke-linecap="round"/><path d="M6 9.5l1 1 2-2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  platform: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="1" y="3" width="14" height="10" rx="1.5"/><path d="M1 6h14" stroke-linecap="round"/><rect x="3" y="8.5" width="4" height="2.5" rx="0.8"/><rect x="9" y="8.5" width="4" height="2.5" rx="0.8"/><path d="M5 6V4.5M11 6V4.5" stroke-linecap="round"/></svg>`
};

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/packs/definitions/fluxnova.ts
var fluxnovaColor = {
  bg: "#fff7ed",
  border: "#f97316",
  stroke: "#ea580c",
  badge: "[FN]"
};
function node6(typeId, label, iconKey, description, opts) {
  return {
    typeId,
    label,
    icon: fluxnovaIcons[iconKey] ?? fluxnovaIcons["engine"],
    color: fluxnovaColor,
    description,
    ...opts?.isContainer ? { isContainer: true } : {},
    ...opts?.defaultChildren ? { defaultChildren: opts.defaultChildren } : {}
  };
}
var fluxnovaPack = {
  id: "fluxnova",
  label: "FluxNova",
  version: "1.0.0",
  color: fluxnovaColor,
  nodes: [
    node6("fluxnova:engine", "BPM Engine", "engine", "FluxNova BPMN 2.0 process execution engine"),
    node6(
      "fluxnova:rest-api",
      "REST API",
      "rest-api",
      "FluxNova REST API layer (200+ endpoints, OpenAPI)"
    ),
    node6("fluxnova:cockpit", "Cockpit", "cockpit", "Process monitoring and operations dashboard"),
    node6(
      "fluxnova:admin",
      "Admin",
      "admin",
      "User/group/tenant management and authorization console"
    ),
    node6(
      "fluxnova:tasklist",
      "Tasklist",
      "tasklist",
      "Task assignment and lifecycle management UI"
    ),
    node6("fluxnova:modeler", "Modeler", "modeler", "BPMN/DMN visual modeling tool"),
    node6(
      "fluxnova:external-task-worker",
      "External Task Worker",
      "external-task-worker",
      "Polyglot service that polls and executes external tasks"
    ),
    node6(
      "fluxnova:dmn-engine",
      "DMN Engine",
      "dmn-engine",
      "Decision Model and Notation rules engine"
    ),
    node6(
      "fluxnova:process-db",
      "Process Database",
      "process-db",
      "Persistent store for process state, history, and audit logs"
    ),
    node6(
      "fluxnova:platform",
      "FluxNova Platform",
      "platform",
      "Container for the full FluxNova deployment",
      {
        isContainer: true,
        defaultChildren: [
          "fluxnova:engine",
          "fluxnova:rest-api",
          "fluxnova:cockpit",
          "fluxnova:admin"
        ]
      }
    )
  ]
};

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/packs/icons/messaging.ts
var messagingIcons = {
  "message-broker": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="5" y="4" width="6" height="8" rx="1.5"/><path d="M2 7h3M11 7h3M2 10h3M11 10h3" stroke-linecap="round"/><path d="M7 7h2M7 9h2" stroke-linecap="round"/></svg>`,
  "event-stream": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M2 4h12M2 8h12M2 12h12" stroke-linecap="round"/><path d="M10 2l2 2-2 2" stroke-linecap="round" stroke-linejoin="round"/><path d="M6 6l-2 2 2 2" stroke-linecap="round" stroke-linejoin="round"/><path d="M10 10l2 2-2 2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  "message-queue": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="3" width="12" height="4" rx="1"/><rect x="2" y="9" width="12" height="4" rx="1"/><path d="M5 5h3M5 11h3" stroke-linecap="round"/><path d="M11 5l1-1M11 11l1-1" stroke-linecap="round"/></svg>`,
  "pub-sub": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="8" cy="8" r="2"/><path d="M8 6V2M8 14v-4M6 8H2M14 8h-4" stroke-linecap="round"/><circle cx="8" cy="2" r="1"/><circle cx="8" cy="14" r="1"/><circle cx="2" cy="8" r="1"/><circle cx="14" cy="8" r="1"/></svg>`,
  "event-bus": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M3 8h10" stroke-linecap="round" stroke-width="2"/><path d="M5 4v4M8 4v4M11 4v4M5 8v4M8 8v4M11 8v4" stroke-linecap="round"/></svg>`,
  "stream-processor": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M2 5h4l2 3-2 3H2" stroke-linejoin="round"/><path d="M8 5h4l2 3-2 3H8" stroke-linejoin="round"/><circle cx="5" cy="8" r="1" fill="currentColor" stroke="none"/></svg>`,
  "schema-registry": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="3" y="2" width="10" height="12" rx="1.5"/><path d="M6 5h4M6 7.5h4M6 10h2" stroke-linecap="round"/><path d="M10 9.5l1.5 1.5L10 12.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  "notification-service": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M5 6c0-1.7 1.3-3 3-3s3 1.3 3 3v3l1.5 1.5H3.5L5 9V6Z" stroke-linejoin="round"/><path d="M6.5 12.5c0 .8.7 1.5 1.5 1.5s1.5-.7 1.5-1.5" stroke-linecap="round"/></svg>`
};

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/packs/definitions/messaging.ts
var messagingColor = {
  bg: "#f0fdfa",
  border: "#0d9488",
  stroke: "#0f766e",
  badge: "[MSG]"
};
function node7(typeId, label, iconKey, description) {
  return {
    typeId,
    label,
    icon: messagingIcons[iconKey] ?? messagingIcons["message-broker"],
    color: messagingColor,
    description
  };
}
var messagingPack = {
  id: "messaging",
  label: "Messaging",
  version: "1.0.0",
  color: messagingColor,
  nodes: [
    node7(
      "messaging:message-broker",
      "Message Broker",
      "message-broker",
      "Message broker for routing and delivering messages between systems"
    ),
    node7(
      "messaging:event-stream",
      "Event Stream",
      "event-stream",
      "Distributed event streaming platform for high-throughput data pipelines"
    ),
    node7(
      "messaging:message-queue",
      "Message Queue",
      "message-queue",
      "Point-to-point asynchronous message queue"
    ),
    node7(
      "messaging:pub-sub",
      "Pub/Sub",
      "pub-sub",
      "Publish-subscribe messaging system for fan-out delivery"
    ),
    node7(
      "messaging:event-bus",
      "Event Bus",
      "event-bus",
      "Application-level event bus for decoupled communication"
    ),
    node7(
      "messaging:stream-processor",
      "Stream Processor",
      "stream-processor",
      "Real-time event stream processing engine"
    ),
    node7(
      "messaging:schema-registry",
      "Schema Registry",
      "schema-registry",
      "Message schema registry and compatibility service"
    ),
    node7(
      "messaging:notification-service",
      "Notification Service",
      "notification-service",
      "Push notification and alerting service"
    )
  ]
};

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/packs/icons/identity.ts
var identityIcons = {
  "identity-provider": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="8" cy="5" r="2.5"/><path d="M4 13c0-2.2 1.8-4 4-4s4 1.8 4 4" stroke-linecap="round"/><path d="M12 3l1 1-1 1M14 4h-3" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  "oauth-server": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="3" y="5" width="10" height="7" rx="1.5"/><path d="M8 2v3" stroke-linecap="round"/><circle cx="8" cy="9" r="1.5"/><path d="M8 10.5V11" stroke-linecap="round"/><circle cx="5" cy="2" r="1"/><circle cx="11" cy="2" r="1"/><path d="M6 2h4" stroke-linecap="round"/></svg>`,
  "oidc-provider": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="8" cy="8" r="5.5"/><path d="M8 4v4l2.5 2.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="8" cy="8" r="1" fill="currentColor" stroke="none"/></svg>`,
  "saml-provider": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="3" width="5" height="4" rx="1"/><rect x="9" y="9" width="5" height="4" rx="1"/><path d="M7 5h2l3 4h-2" stroke-linecap="round" stroke-linejoin="round"/><path d="M4 7v2l3 4" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  "certificate-authority": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="3" y="2" width="10" height="8" rx="1.5"/><path d="M6.5 6l1 1 2-2.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M6 10v4l2-1 2 1v-4" stroke-linejoin="round"/></svg>`,
  "token-service": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="8" cy="8" r="4.5"/><path d="M8 5.5v5M6 8h4" stroke-linecap="round"/><path d="M13 3l1 1M13 13l1-1M2 3l1 1M2 13l1-1" stroke-linecap="round"/></svg>`,
  "mfa-service": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="6" width="5" height="7" rx="1"/><path d="M3.5 9h2M3.5 11h2" stroke-linecap="round"/><rect x="9" y="3" width="5" height="5" rx="1"/><path d="M10.5 5.5h2" stroke-linecap="round"/><path d="M11.5 4v3" stroke-linecap="round"/><path d="M9 10h5v3H9z" rx="1"/><circle cx="11.5" cy="11.5" r="0.5" fill="currentColor" stroke="none"/></svg>`,
  "policy-engine": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M8 2L3 4.5v4c0 3 2.2 5 5 6.5 2.8-1.5 5-3.5 5-6.5v-4L8 2Z" stroke-linejoin="round"/><path d="M6 8l1.5 1.5L10 7" stroke-linecap="round" stroke-linejoin="round"/></svg>`
};

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/packs/definitions/identity.ts
var identityColor = {
  bg: "#fff1f2",
  border: "#e11d48",
  stroke: "#be123c",
  badge: "[IAM]"
};
function node8(typeId, label, iconKey, description) {
  return {
    typeId,
    label,
    icon: identityIcons[iconKey] ?? identityIcons["identity-provider"],
    color: identityColor,
    description
  };
}
var identityPack = {
  id: "identity",
  label: "Identity & Access",
  version: "1.0.0",
  color: identityColor,
  nodes: [
    node8(
      "identity:identity-provider",
      "Identity Provider",
      "identity-provider",
      "Central identity provider (IdP) for authentication"
    ),
    node8(
      "identity:oauth-server",
      "OAuth Server",
      "oauth-server",
      "OAuth 2.0 authorization server"
    ),
    node8(
      "identity:oidc-provider",
      "OIDC Provider",
      "oidc-provider",
      "OpenID Connect identity provider"
    ),
    node8(
      "identity:saml-provider",
      "SAML Provider",
      "saml-provider",
      "SAML federation identity/service provider"
    ),
    node8(
      "identity:certificate-authority",
      "Certificate Authority",
      "certificate-authority",
      "PKI certificate authority for certificate lifecycle"
    ),
    node8(
      "identity:token-service",
      "Token Service",
      "token-service",
      "Security Token Service (STS) for token issuance"
    ),
    node8(
      "identity:mfa-service",
      "MFA Service",
      "mfa-service",
      "Multi-factor authentication service"
    ),
    node8(
      "identity:policy-engine",
      "Policy Engine",
      "policy-engine",
      "Access policy decision engine (OPA-style)"
    )
  ]
};

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/packs/icons/opengris.ts
var opengrisIcons = {
  scheduler: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="8" cy="8" r="2"/><path d="M8 2v2M8 12v2M2 8h2M12 8h2M3.5 3.5l1.5 1.5M11 11l1.5 1.5M3.5 12.5l1.5-1.5M11 5l1.5-1.5" stroke-linecap="round"/></svg>`,
  worker: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="4" width="12" height="8" rx="1.5"/><path d="M8 6v4M6 8h4" stroke-linecap="round"/></svg>`,
  "worker-manager": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="1" y="3" width="14" height="10" rx="1.5" stroke-dasharray="3 1.5"/><rect x="3" y="6" width="4" height="4" rx="1"/><rect x="9" y="6" width="4" height="4" rx="1"/></svg>`,
  client: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="2" y="3" width="12" height="8" rx="1.5"/><path d="M5 14h6M8 11v3" stroke-linecap="round"/></svg>`,
  "object-storage": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><ellipse cx="8" cy="5" rx="5" ry="2"/><path d="M3 5v6c0 1.1 2.24 2 5 2s5-.9 5-2V5"/><path d="M3 8c0 1.1 2.24 2 5 2s5-.9 5-2" stroke-linecap="round"/></svg>`,
  cluster: `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><rect x="1" y="2" width="14" height="12" rx="2"/><rect x="3" y="5" width="3" height="3" rx="0.7"/><rect x="7" y="5" width="3" height="3" rx="0.7"/><rect x="5" y="9" width="3" height="3" rx="0.7"/></svg>`,
  "task-graph": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><circle cx="3" cy="8" r="2"/><circle cx="13" cy="4" r="2"/><circle cx="13" cy="12" r="2"/><path d="M5 8l6-3M5 8l6 3" stroke-linecap="round"/></svg>`,
  "parallel-function": `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M4 3v10M7 3v10M10 3v10" stroke-linecap="round"/><path d="M12 8l2 0M14 8l-2-2M14 8l-2 2" stroke-linecap="round" stroke-linejoin="round"/></svg>`
};

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/packs/definitions/opengris.ts
var opengrisColor = {
  bg: "#f0fdf4",
  border: "#16a34a",
  stroke: "#15803d",
  badge: "[OGRIS]"
};
function node9(typeId, label, iconKey, description, opts) {
  return {
    typeId,
    label,
    icon: opengrisIcons[iconKey] ?? opengrisIcons["scheduler"],
    color: opengrisColor,
    description,
    ...opts?.isContainer ? { isContainer: true } : {},
    ...opts?.defaultChildren ? { defaultChildren: opts.defaultChildren } : {}
  };
}
var openGrisPack = {
  id: "opengris",
  label: "OpenGRIS",
  version: "1.0.0",
  color: opengrisColor,
  nodes: [
    node9(
      "opengris:scheduler",
      "Scheduler",
      "scheduler",
      "Central hub that routes tasks from clients to available workers via Cap'n Proto/ZeroMQ"
    ),
    node9(
      "opengris:worker",
      "Worker",
      "worker",
      "Executes distributed tasks assigned by the scheduler; runs on GNU/Linux"
    ),
    node9(
      "opengris:worker-manager",
      "Worker Manager",
      "worker-manager",
      "Provisions and terminates workers on demand via adapters (Baremetal, AWS Batch, AWS ECS, IBM Symphony)",
      { isContainer: true }
    ),
    node9(
      "opengris:client",
      "Client",
      "client",
      "Submits tasks to the scheduler and retrieves results; cross-platform (Windows/Linux)"
    ),
    node9(
      "opengris:object-storage",
      "Object Storage",
      "object-storage",
      "Stores serialized task arguments and results; C++ implementation for performance"
    ),
    node9(
      "opengris:cluster",
      "Cluster",
      "cluster",
      "Container grouping a full Scaler deployment (scheduler, workers, object storage)",
      {
        isContainer: true,
        defaultChildren: ["opengris:scheduler", "opengris:worker", "opengris:object-storage"]
      }
    ),
    node9(
      "opengris:task-graph",
      "Task Graph",
      "task-graph",
      "DAG-based task dependency graph from opengris-pargraph; nodes are functions, edges are data dependencies"
    ),
    node9(
      "opengris:parallel-function",
      "Parallel Function",
      "parallel-function",
      "Function decorated with @parallel from opengris-parfun executing via map-reduce across worker pool"
    )
  ]
};

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/packs/index.ts
function initAllPacks() {
  registerPack(corePack);
  registerPack(fluxnovaPack);
  registerPack(aiPack);
  registerPack(awsPack);
  registerPack(gcpPack);
  registerPack(azurePack);
  registerPack(kubernetesPack);
  registerPack(messagingPack);
  registerPack(identityPack);
  registerPack(openGrisPack);
}

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/render/elkRender.ts
import ELKImport from "elkjs/lib/elk.bundled.js";

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/render/nodeRenderer.ts
var NODE_TYPE_FILL = {
  actor: "#4A90D9",
  system: "#2ECC71",
  service: "#E67E22",
  database: "#9B59B6",
  network: "#1ABC9C",
  webclient: "#3498DB",
  ecosystem: "#27AE60",
  ldap: "#8E44AD",
  "data-asset": "#E74C3C"
};
var DEFAULT_FILL = "#7F8C8D";
var CORE_TEXT_COLOR = "#ffffff";
function getNodeStyle(nodeType) {
  const packEntry = resolvePackNode(nodeType);
  if (packEntry) {
    return {
      fill: packEntry.color.bg,
      stroke: packEntry.color.stroke,
      textColor: "#1a1a1a"
      // Pack nodes use light backgrounds, dark text
    };
  }
  const fill = NODE_TYPE_FILL[nodeType] ?? DEFAULT_FILL;
  return { fill, stroke: "#333", textColor: CORE_TEXT_COLOR };
}
function getNodeIcon(nodeType) {
  const packEntry = resolvePackNode(nodeType);
  return packEntry?.icon ?? null;
}
function escapeXml(str) {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
function renderNodeSvg(node10) {
  const { x, y, width, height, name, nodeType, description } = node10;
  const style = getNodeStyle(nodeType);
  const icon = getNodeIcon(nodeType);
  const parts = [];
  parts.push(
    `<g class="calm-node" data-node-id="${escapeXml(node10.calmId ?? node10.id)}" data-description="${escapeXml(description ?? "")}" style="cursor:pointer">`
  );
  parts.push(
    `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="6" ry="6" fill="${style.fill}" stroke="${style.stroke}" stroke-width="1.5"/>`
  );
  if (icon && icon.length > 0) {
    const iconX = x + 8;
    const iconY = y + 8;
    parts.push(
      `<svg x="${iconX}" y="${iconY}" width="24" height="24" viewBox="0 0 24 24" overflow="hidden">`,
      icon,
      `</svg>`
    );
    const textX = x + 40;
    const textY = y + height / 2 - 6;
    const availableWidth = width - 44;
    parts.push(
      `<text x="${textX}" y="${textY}" dominant-baseline="middle" font-family="sans-serif" font-size="11" font-weight="bold" fill="${style.textColor}" clip-path="url(#clip-${escapeXml(node10.id)})">${escapeXml(name)}</text>`
    );
    void availableWidth;
    const badgeX = textX;
    const badgeY = y + height / 2 + 8;
    parts.push(
      `<text x="${badgeX}" y="${badgeY}" dominant-baseline="middle" font-family="sans-serif" font-size="9" fill="${style.textColor}" opacity="0.7">${escapeXml(nodeType)}</text>`
    );
  } else {
    const cx = x + width / 2;
    parts.push(
      `<text x="${cx}" y="${y + height / 2 - 8}" text-anchor="middle" dominant-baseline="middle" font-family="sans-serif" font-size="11" font-weight="bold" fill="${style.textColor}">${escapeXml(name)}</text>`,
      `<text x="${cx}" y="${y + height / 2 + 8}" text-anchor="middle" dominant-baseline="middle" font-family="sans-serif" font-size="9" fill="${style.textColor}" opacity="0.8">${escapeXml(nodeType)}</text>`
    );
  }
  parts.push(`</g>`);
  return parts.join("\n");
}
function hexToRgba(hex, alpha) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) return `rgba(127,127,127,${alpha})`;
  const [, r, g, b] = m;
  return `rgba(${parseInt(r, 16)},${parseInt(g, 16)},${parseInt(b, 16)},${alpha})`;
}
function renderContainerSvg(input) {
  const { id, calmId, x, y, width, height, name, nodeType, description, theme } = input;
  const style = getNodeStyle(nodeType);
  const fill = theme === "dark" ? "rgba(255,255,255,0.03)" : hexToRgba(style.fill, 0.06);
  const labelColor = theme === "dark" ? "#e5e5e5" : "#333";
  const bounds = `${x},${y},${width},${height}`;
  return [
    `<g class="calm-container" data-container-id="${escapeXml(id)}" data-node-id="${escapeXml(calmId ?? id)}" data-description="${escapeXml(description)}" data-bounds="${bounds}">`,
    `  <rect x="${x}" y="${y}" width="${width}" height="${height}" rx="10" fill="${fill}" stroke="${style.fill}" stroke-width="1.5"/>`,
    `  <text x="${x + 12}" y="${y + 20}" font-family="sans-serif" font-size="13" font-weight="bold" fill="${labelColor}">${escapeXml(name)}</text>`,
    `  <text x="${x + 12}" y="${y + 34}" font-family="sans-serif" font-size="10" fill="${labelColor}" opacity="0.7">${escapeXml(nodeType)}</text>`,
    `</g>`
  ].join("\n");
}

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/helpers.ts
function getRelationshipVariant(rt) {
  if (rt.connects !== void 0) return "connects";
  if (rt["composed-of"] !== void 0) return "composed-of";
  if (rt.interacts !== void 0) return "interacts";
  if (rt["deployed-in"] !== void 0) return "deployed-in";
  return "options";
}
function getConnectsEndpoints(rel) {
  const c = rel["relationship-type"].connects;
  if (!c) return null;
  return { source: c.source.node, destination: c.destination.node };
}
function getContainerAndNodes(rel) {
  const rt = rel["relationship-type"];
  if (rt["composed-of"]) {
    return { container: rt["composed-of"].container, nodes: rt["composed-of"].nodes };
  }
  if (rt["deployed-in"]) {
    return { container: rt["deployed-in"].container, nodes: rt["deployed-in"].nodes };
  }
  return null;
}
function getActorAndNodes(rel) {
  const i = rel["relationship-type"].interacts;
  if (!i) return null;
  return { actor: i.actor, nodes: i.nodes };
}
function getReferencedNodeIds(rel) {
  const rt = rel["relationship-type"];
  if (rt.connects) {
    const out = [];
    if (rt.connects.source?.node) out.push(rt.connects.source.node);
    if (rt.connects.destination?.node) out.push(rt.connects.destination.node);
    return out;
  }
  if (rt["composed-of"]) {
    const co = rt["composed-of"];
    const out = [];
    if (co.container) out.push(co.container);
    if (Array.isArray(co.nodes)) out.push(...co.nodes);
    return out;
  }
  if (rt["deployed-in"]) {
    const d = rt["deployed-in"];
    const out = [];
    if (d.container) out.push(d.container);
    if (Array.isArray(d.nodes)) out.push(...d.nodes);
    return out;
  }
  if (rt.interacts) {
    const i = rt.interacts;
    const out = [];
    if (i.actor) out.push(i.actor);
    if (Array.isArray(i.nodes)) out.push(...i.nodes);
    return out;
  }
  return [];
}

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/render/flowOverlay.ts
function renderFlowOverlay(flow, edgeLayoutsByRelationship, idPrefix = "calm") {
  const parts = ['<g class="flow-overlay">'];
  let pathIndex = 0;
  for (const transition of flow.transitions) {
    const layouts = (edgeLayoutsByRelationship.get(transition["relationship-unique-id"]) ?? []).filter(
      (l) => l.points.length >= 2
    );
    const badgeEdge = layouts[0];
    if (badgeEdge === void 0) continue;
    const direction = transition.direction ?? "source-to-destination";
    const keyPoints = direction === "destination-to-source" ? "1;0" : "0;1";
    for (const edge of layouts) {
      const pathId = escapeAttr(`${idPrefix}-flow-path-${pathIndex++}`);
      const pathD = edge.points.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x},${p.y}`).join(" ");
      parts.push(
        `<path id="${pathId}" d="${pathD}" fill="none" stroke="none"/>`
      );
      parts.push(
        `<circle r="5" fill="#3b82f6" stroke="#fff" stroke-width="1.5">`,
        `  <animateMotion dur="1.8s" repeatCount="indefinite" keyPoints="${keyPoints}" keyTimes="0;1" calcMode="linear">`,
        `    <mpath href="#${pathId}"/>`,
        `  </animateMotion>`,
        `</circle>`
      );
    }
    const midIdx = Math.floor(badgeEdge.points.length / 2);
    const midPoint = badgeEdge.points[midIdx] ?? badgeEdge.points[0];
    if (midPoint === void 0) continue;
    const midX = midPoint.x;
    const midY = midPoint.y;
    parts.push(
      `<g class="flow-badge" data-description="${escapeAttr(transition.description)}">`,
      `  <circle cx="${midX}" cy="${midY}" r="10" fill="#3b82f6"/>`,
      `  <text x="${midX}" y="${midY}" fill="white" font-size="9" font-weight="bold" text-anchor="middle" dominant-baseline="central">${escapeAttr(String(transition["sequence-number"]))}</text>`,
      `  <title>${escapeAttr(transition.description)}</title>`,
      `</g>`
    );
  }
  parts.push("</g>");
  return parts.join("\n");
}
function applyFlowDimming(elementId, activeFlowEdgeIds, isEdge) {
  if (activeFlowEdgeIds.size === 0) return "1";
  if (isEdge) {
    return activeFlowEdgeIds.has(elementId) ? "1" : "0.3";
  }
  return "1";
}
function getFlowNodeIds(arch, flow) {
  const nodeIds = /* @__PURE__ */ new Set();
  const flowEdgeIds = new Set(flow.transitions.map((t) => t["relationship-unique-id"]));
  for (const rel of arch.relationships ?? []) {
    if (flowEdgeIds.has(rel["unique-id"])) {
      for (const nodeId of getReferencedNodeIdsWithFlatFallback(rel)) {
        nodeIds.add(nodeId);
      }
    }
  }
  return nodeIds;
}
function getReferencedNodeIdsWithFlatFallback(rel) {
  const raw = rel;
  if (typeof raw["relationship-type"] === "string") {
    const out = [];
    if (typeof raw.source === "string") out.push(raw.source);
    if (typeof raw.destination === "string") out.push(raw.destination);
    return out;
  }
  return getReferencedNodeIds(rel);
}
function escapeAttr(str) {
  return str.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/render/edgeRenderer.ts
var RELATIONSHIP_DASH = {
  connects: "none",
  interacts: "6,3",
  "deployed-in": "2,3",
  "composed-of": "8,2,2,2",
  options: "4,4,1,4"
};
var DEFAULT_DASH = "none";
function renderEdgeMarkers(idPrefix = "calm") {
  const prefix = escapeAttr(idPrefix);
  return [
    "<defs>",
    // Single reusable arrow marker
    `<marker id="${prefix}-arrow" markerWidth="10" markerHeight="10" refX="9" refY="5" orient="auto-start-reverse">`,
    '  <path d="M 0 0 L 10 5 L 0 10 z" fill="#555"/>',
    "</marker>",
    // Dashed edge marker (same shape, different color for interacts)
    `<marker id="${prefix}-arrow-dashed" markerWidth="10" markerHeight="10" refX="9" refY="5" orient="auto-start-reverse">`,
    '  <path d="M 0 0 L 10 5 L 0 10 z" fill="#888"/>',
    "</marker>",
    "</defs>"
  ].join("\n");
}
function renderEdgeSvg(edge, idPrefix = "calm") {
  if (edge.points.length < 2) return "";
  const relType = edge.relationshipType ?? "connects";
  const dashArray = RELATIONSHIP_DASH[relType] ?? DEFAULT_DASH;
  const strokeColor = relType === "interacts" ? "#888" : "#555";
  const markerId = escapeAttr(`${idPrefix}-${relType === "interacts" ? "arrow-dashed" : "arrow"}`);
  const pointsStr = edge.points.map((p) => `${p.x},${p.y}`).join(" ");
  const dashAttr = dashArray !== "none" ? ` stroke-dasharray="${dashArray}"` : "";
  return `<polyline points="${pointsStr}" fill="none" stroke="${strokeColor}" stroke-width="1.5"${dashAttr} marker-end="url(#${markerId})"/>`;
}

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/render/relationshipEdges.ts
function isFlatRelationship(rel) {
  const raw = rel;
  return typeof raw["relationship-type"] === "string" && typeof raw.source === "string" && typeof raw.destination === "string";
}
function relationshipToEdges(rel) {
  const uid = rel["unique-id"];
  if (isFlatRelationship(rel)) {
    const raw = rel;
    const variant2 = raw["relationship-type"];
    if (!rel.source || !rel.destination) return [];
    return [{ id: uid, relationshipId: uid, source: rel.source, target: rel.destination, variant: variant2 }];
  }
  const rt = rel["relationship-type"];
  const variant = getRelationshipVariant(rt);
  switch (variant) {
    case "connects": {
      const endpoints = getConnectsEndpoints(rel);
      if (!endpoints || !endpoints.source || !endpoints.destination) return [];
      return [{ id: uid, relationshipId: uid, source: endpoints.source, target: endpoints.destination, variant }];
    }
    case "interacts": {
      const actorAndNodes = getActorAndNodes(rel);
      if (!actorAndNodes || !actorAndNodes.actor) return [];
      return buildFanOutEdges(uid, actorAndNodes.actor, actorAndNodes.nodes, variant);
    }
    case "composed-of":
    case "deployed-in": {
      const containerAndNodes = getContainerAndNodes(rel);
      if (!containerAndNodes || !containerAndNodes.container) return [];
      return buildFanOutEdges(uid, containerAndNodes.container, containerAndNodes.nodes, variant);
    }
    case "options":
    default:
      return [];
  }
}
function buildFanOutEdges(uid, source, nodes, variant) {
  const validNodes = (nodes ?? []).filter((n) => typeof n === "string" && n.length > 0);
  if (validNodes.length === 0) return [];
  const [firstNode] = validNodes;
  if (validNodes.length === 1 && firstNode !== void 0) {
    return [{ id: uid, relationshipId: uid, source, target: firstNode, variant }];
  }
  return validNodes.map((target, index) => ({
    id: `${uid}__${index}`,
    relationshipId: uid,
    source,
    target,
    variant
  }));
}
function freeId(base, taken) {
  let candidate = base;
  for (let n = 2; taken.has(candidate); n++) candidate = `${base}_${n}`;
  taken.add(candidate);
  return candidate;
}
function expandEdgesToInstances(edges, instancesOf, ancestorsOf) {
  const takenIds = new Set(edges.map((e) => e.id));
  const copyEdgeId = (id, i) => freeId(`${id}__copy${i}`, takenIds);
  const ancestors = (id) => ancestorsOf.get(id) ?? [];
  const contains = (outer, inner) => ancestors(inner).includes(outer);
  return edges.flatMap((edge) => {
    const sources = instancesOf.get(edge.source) ?? [edge.source];
    const targets = instancesOf.get(edge.target) ?? [edge.target];
    if (sources.length === 1 && targets.length === 1) {
      return [{ ...edge, source: sources[0], target: targets[0] }];
    }
    const drawings = [...sources, ...targets];
    const everywhere = new Set(ancestors(drawings[0]).filter((x) => drawings.every((d) => ancestors(d).includes(x))));
    const sharedContainers = (a, b) => {
      const ofB = new Set(ancestors(b));
      return ancestors(a).filter((x) => ofB.has(x) && !everywhere.has(x)).length;
    };
    const pairs = sources.flatMap(
      (source) => targets.map((target) => ({ source, target, score: sharedContainers(source, target) }))
    );
    const nested = pairs.filter((p) => contains(p.source, p.target) || contains(p.target, p.source));
    const bestForSource = /* @__PURE__ */ new Map();
    const bestForTarget = /* @__PURE__ */ new Map();
    for (const p of pairs) {
      bestForSource.set(p.source, Math.max(bestForSource.get(p.source) ?? 0, p.score));
      bestForTarget.set(p.target, Math.max(bestForTarget.get(p.target) ?? 0, p.score));
    }
    const shared = [];
    const linked = /* @__PURE__ */ new Set();
    for (const p of pairs) {
      if (p.score === 0 || p.score !== bestForSource.get(p.source) || p.score !== bestForTarget.get(p.target)) continue;
      if (linked.has(p.source) && linked.has(p.target)) continue;
      linked.add(p.source).add(p.target);
      shared.push(p);
    }
    let kept = nested;
    if (kept.length === 0) kept = sources.length === 1 || targets.length === 1 ? pairs : shared;
    if (kept.length === 0) kept = [pairs.find((p) => p.source === edge.source && p.target === edge.target)];
    return kept.map((p, i) => ({ ...edge, id: i === 0 ? edge.id : copyEdgeId(edge.id, i), source: p.source, target: p.target }));
  });
}

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/render/containment.ts
function emptyContainmentPlan() {
  return {
    childrenOf: /* @__PURE__ */ new Map(),
    parentsOf: /* @__PURE__ */ new Map(),
    fallbackEdges: [],
    consumedRelationshipIds: /* @__PURE__ */ new Set()
  };
}
function isNestedContainment(rel) {
  if (isFlatRelationship(rel)) return false;
  const variant = getRelationshipVariant(rel["relationship-type"]);
  return variant === "composed-of" || variant === "deployed-in";
}
function hasAncestor(parentsOf, start, target) {
  const stack = [...parentsOf.get(start) ?? []];
  const seen = /* @__PURE__ */ new Set();
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === target) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    stack.push(...parentsOf.get(current) ?? []);
  }
  return false;
}
function planContainment(relationships, knownNodeIds, { sharedMembers = true } = {}) {
  const plan = emptyContainmentPlan();
  for (const rel of relationships) {
    if (!isNestedContainment(rel)) continue;
    const uid = rel["unique-id"];
    const variant = getRelationshipVariant(rel["relationship-type"]);
    const containerAndNodes = getContainerAndNodes(rel);
    if (!containerAndNodes || !containerAndNodes.container) continue;
    const { container } = containerAndNodes;
    const members = (containerAndNodes.nodes ?? []).filter(
      (n) => typeof n === "string" && n.length > 0
    );
    if (members.length === 0) continue;
    const rejected = [];
    for (const member of members) {
      const parents = plan.parentsOf.get(member) ?? [];
      if (parents.includes(container)) continue;
      const satisfiable = knownNodeIds.has(container) && knownNodeIds.has(member) && member !== container && (sharedMembers || parents.length === 0) && !hasAncestor(plan.parentsOf, container, member);
      if (satisfiable) {
        const siblings = plan.childrenOf.get(container) ?? [];
        siblings.push(member);
        plan.childrenOf.set(container, siblings);
        plan.parentsOf.set(member, [...parents, container]);
      } else {
        rejected.push(member);
      }
    }
    if (rejected.length === 0) {
      plan.consumedRelationshipIds.add(uid);
    } else if (rejected.length === 1) {
      plan.fallbackEdges.push({
        id: uid,
        relationshipId: uid,
        source: container,
        target: rejected[0],
        variant
      });
    } else {
      rejected.forEach((target, index) => {
        plan.fallbackEdges.push({
          id: `${uid}__${index}`,
          relationshipId: uid,
          source: container,
          target,
          variant
        });
      });
    }
  }
  for (const [member, parents] of plan.parentsOf) {
    const redundant = parents.filter((p) => parents.some((q) => q !== p && hasAncestor(plan.parentsOf, q, p)));
    if (redundant.length === 0) continue;
    plan.parentsOf.set(member, parents.filter((p) => !redundant.includes(p)));
    for (const p of redundant) plan.childrenOf.set(p, (plan.childrenOf.get(p) ?? []).filter((c) => c !== member));
  }
  return plan;
}

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/render/elkRender.ts
var ELK = ELKImport.default ?? ELKImport;
var MAX_COPIES = 1e3;
function countCopies(plan) {
  const counts = /* @__PURE__ */ new Map();
  const count = (id) => {
    const known = counts.get(id);
    if (known !== void 0) return known;
    const parents = plan.parentsOf.get(id) ?? [];
    const result = parents.length === 0 ? 1 : parents.reduce((sum, p) => sum + count(p), 0);
    counts.set(id, result);
    return result;
  };
  return [...plan.parentsOf.keys()].reduce((sum, id) => sum + count(id) - 1, 0);
}
async function renderELKDiagram(arch, options = {}) {
  const { theme = "light", direction = "DOWN", flow: flowId, containers = "nested", idPrefix = "calm" } = options;
  const nodes = arch.nodes ?? [];
  const relationships = arch.relationships ?? [];
  if (nodes.length === 0) {
    const bgColor2 = theme === "dark" ? "#1e1e1e" : "#f5f5f5";
    const textColor = theme === "dark" ? "#ccc" : "#999";
    return `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="150" style="background:${bgColor2}"><text x="150" y="75" text-anchor="middle" font-family="sans-serif" font-size="14" fill="${textColor}">No nodes</text></svg>`;
  }
  const knownNodeIds = new Set(nodes.map((n) => n["unique-id"]));
  const containersMode = containers === "edges" ? "edges" : "nested";
  let plan = containersMode === "nested" ? planContainment(relationships, knownNodeIds) : emptyContainmentPlan();
  let copiesLimited = countCopies(plan) > MAX_COPIES;
  if (copiesLimited) {
    plan = planContainment(relationships, knownNodeIds, { sharedMembers: false });
  }
  const relationshipEdges = relationships.filter((r) => containersMode === "edges" || !isNestedContainment(r)).flatMap((r) => relationshipToEdges(r));
  const NODE_WIDTH = 180;
  const NODE_HEIGHT = 70;
  const nodeNameMap = new Map(nodes.map((n) => [n["unique-id"], n.name]));
  function draw(plan2) {
    const calmIdOf2 = /* @__PURE__ */ new Map();
    const instancesOf = /* @__PURE__ */ new Map();
    const ancestorsOf = /* @__PURE__ */ new Map();
    const takenIds = new Set(knownNodeIds);
    function renderIdFor(id, parentRenderId) {
      if (parentRenderId === plan2.parentsOf.get(id)?.[0]) return id;
      return freeId(`${id}__in__${parentRenderId}`, takenIds);
    }
    function buildElkNode(id, parentRenderId, ancestors = []) {
      const renderId = renderIdFor(id, parentRenderId);
      calmIdOf2.set(renderId, id);
      instancesOf.set(id, [...instancesOf.get(id) ?? [], renderId]);
      ancestorsOf.set(renderId, ancestors);
      const members = plan2.childrenOf.get(id);
      const label = { text: nodeNameMap.get(id) ?? id };
      if (members && members.length > 0) {
        return {
          id: renderId,
          labels: [label],
          layoutOptions: { "elk.padding": "[top=44.0,left=16.0,bottom=16.0,right=16.0]" },
          children: members.map((m) => buildElkNode(m, renderId, [...ancestors, renderId]))
        };
      }
      return { id: renderId, width: NODE_WIDTH, height: NODE_HEIGHT, labels: [label] };
    }
    const topLevelIds = [...new Set(nodes.map((n) => n["unique-id"]))].filter((id) => !plan2.parentsOf.has(id));
    const topLevelChildren2 = topLevelIds.map((id) => buildElkNode(id));
    const diagramEdges = [...relationshipEdges, ...plan2.fallbackEdges];
    const renderEdges2 = expandEdgesToInstances(diagramEdges, instancesOf, ancestorsOf);
    return { calmIdOf: calmIdOf2, topLevelChildren: topLevelChildren2, diagramEdges, renderEdges: renderEdges2 };
  }
  let drawn = draw(plan);
  if (drawn.renderEdges.length - drawn.diagramEdges.length > MAX_COPIES) {
    plan = planContainment(relationships, knownNodeIds, { sharedMembers: false });
    copiesLimited = true;
    drawn = draw(plan);
  }
  if (copiesLimited) {
    console.warn("The diagram is too large to draw a node in each of its containers. Each node is drawn in one container only.");
  }
  const { calmIdOf, topLevelChildren, renderEdges } = drawn;
  const graph = {
    id: "root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": direction,
      "elk.layered.spacing.nodeNodeBetweenLayers": "80",
      "elk.spacing.nodeNode": "60",
      // edgeCoords ROOT: edge sections arrive root-relative, so the edge-drawing
      // loop needs no offset math (node coords stay parent-relative — see placeNodes).
      "org.eclipse.elk.json.edgeCoords": "ROOT",
      // INCLUDE_CHILDREN: lets the layered algorithm route edges across hierarchy levels.
      "elk.hierarchyHandling": "INCLUDE_CHILDREN"
    },
    children: topLevelChildren,
    edges: renderEdges.map((e) => ({
      id: e.id,
      sources: [e.source],
      targets: [e.target]
    }))
  };
  const elk = new ELK();
  const layouted = await elk.layout(graph);
  const nodeTypeMap = /* @__PURE__ */ new Map();
  const nodeDescMap = /* @__PURE__ */ new Map();
  for (const n of nodes) {
    nodeTypeMap.set(n["unique-id"], n["node-type"]);
    nodeDescMap.set(n["unique-id"], n.description ?? "");
  }
  const relTypeMap = /* @__PURE__ */ new Map();
  const relIdByRenderId = /* @__PURE__ */ new Map();
  for (const e of renderEdges) {
    relTypeMap.set(e.id, e.variant);
    relIdByRenderId.set(e.id, e.relationshipId);
  }
  const placed = [];
  function placeNodes(children, offsetX, offsetY, depth) {
    for (const child of children ?? []) {
      const x = (child.x ?? 0) + offsetX;
      const y = (child.y ?? 0) + offsetY;
      placed.push({
        id: child.id,
        x,
        y,
        width: child.width ?? NODE_WIDTH,
        height: child.height ?? NODE_HEIGHT,
        label: child.labels?.[0]?.text ?? child.id,
        depth,
        isContainer: (plan.childrenOf.get(calmIdOf.get(child.id) ?? child.id)?.length ?? 0) > 0
      });
      placeNodes(child.children, x, y, depth + 1);
    }
  }
  placeNodes(layouted.children, 0, 0, 0);
  const PADDING = 40;
  const topLevelPlaced = placed.filter((p) => p.depth === 0);
  const svgWidth = Math.max(400, ...topLevelPlaced.map((p) => p.x + p.width + PADDING));
  const svgHeight = Math.max(200, ...topLevelPlaced.map((p) => p.y + p.height + PADDING));
  const bgColor = theme === "dark" ? "#1e1e1e" : "transparent";
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${svgWidth}" height="${svgHeight}" viewBox="0 0 ${svgWidth} ${svgHeight}" style="background:${bgColor}">`
  ];
  const edgeColor = theme === "dark" ? "#aaa" : "#555";
  parts.push(
    `<style>`,
    `.calm-node { transition: opacity 0.15s; }`,
    `.calm-node:hover { opacity: 0.85; }`,
    `</style>`
  );
  parts.push(renderEdgeMarkers(idPrefix));
  const activeFlow = flowId ? (arch.flows ?? []).find((f) => f["unique-id"] === flowId) ?? null : null;
  const activeFlowEdgeIds = new Set(
    activeFlow ? activeFlow.transitions.map((t) => t["relationship-unique-id"]) : []
  );
  const activeFlowNodeIds = activeFlow ? getFlowNodeIds(arch, activeFlow) : /* @__PURE__ */ new Set();
  const edgeLayoutsByRelationship = /* @__PURE__ */ new Map();
  for (const p of placed.filter((n) => n.isContainer).sort((a, b) => a.depth - b.depth)) {
    const calmId = calmIdOf.get(p.id) ?? p.id;
    const nodeType = nodeTypeMap.get(calmId) ?? "system";
    const description = nodeDescMap.get(calmId) ?? "";
    const nodeOpacity = activeFlow && activeFlowNodeIds.size > 0 && !activeFlowNodeIds.has(calmId) ? "0.3" : "1";
    const containerSvg = renderContainerSvg({
      id: p.id,
      calmId,
      x: p.x,
      y: p.y,
      width: p.width,
      height: p.height,
      name: p.label,
      nodeType,
      description,
      theme
    });
    parts.push(nodeOpacity !== "1" ? `<g opacity="${nodeOpacity}">${containerSvg}</g>` : containerSvg);
  }
  for (const edge of layouted.edges ?? []) {
    for (const section of edge.sections ?? []) {
      const points = [];
      if (section.startPoint) {
        points.push({ x: section.startPoint.x, y: section.startPoint.y });
      }
      for (const bp of section.bendPoints ?? []) {
        points.push({ x: bp.x, y: bp.y });
      }
      if (section.endPoint) {
        points.push({ x: section.endPoint.x, y: section.endPoint.y });
      }
      if (points.length >= 2) {
        const relationshipId = relIdByRenderId.get(edge.id) ?? edge.id;
        const layouts = edgeLayoutsByRelationship.get(relationshipId) ?? [];
        layouts.push({ id: edge.id, points });
        edgeLayoutsByRelationship.set(relationshipId, layouts);
        const relType = relTypeMap.get(edge.id);
        const edgeOpacity = applyFlowDimming(relationshipId, activeFlowEdgeIds, true);
        const edgeSvg = renderEdgeSvg({
          id: edge.id,
          points,
          relationshipType: relType
        }, idPrefix).replace('stroke="#555"', `stroke="${edgeColor}"`).replace('stroke="#888"', `stroke="${edgeColor}"`);
        if (activeFlow) {
          parts.push(`<g opacity="${edgeOpacity}">${edgeSvg}</g>`);
        } else {
          parts.push(edgeSvg);
        }
      }
    }
  }
  for (const p of placed.filter((n) => !n.isContainer)) {
    const calmId = calmIdOf.get(p.id) ?? p.id;
    const nodeType = nodeTypeMap.get(calmId) ?? "system";
    const description = nodeDescMap.get(calmId) ?? "";
    const nodeOpacity = activeFlow && activeFlowNodeIds.size > 0 && !activeFlowNodeIds.has(calmId) ? "0.3" : "1";
    const nodeSvg = renderNodeSvg({
      id: p.id,
      calmId,
      x: p.x,
      y: p.y,
      width: p.width,
      height: p.height,
      name: p.label,
      nodeType,
      description
    });
    if (activeFlow && nodeOpacity !== "1") {
      parts.push(`<g opacity="${nodeOpacity}">${nodeSvg}</g>`);
    } else {
      parts.push(nodeSvg);
    }
  }
  if (activeFlow) {
    parts.push(renderFlowOverlay(activeFlow, edgeLayoutsByRelationship, idPrefix));
  }
  parts.push("</svg>");
  return parts.join("\n");
}

// ../../../../tmp/tmp.ZwNh14jQ3H/src/calm-diagram/src/render/index.ts
initAllPacks();
export {
  expandEdgesToInstances,
  initAllPacks,
  isNestedContainment,
  planContainment,
  relationshipToEdges,
  renderELKDiagram,
  resolvePackNode
};
