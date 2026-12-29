# A generic application on AWS: web frontend, API backend, PostgreSQL database, file storage,
# a function that processes uploads and a service that sends notifications.
# See README.md. A plan creates nothing; `apply` would create resources that cost money.
terraform {
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
  }
}

provider "aws" {
  region = var.region

  # For planning without an AWS account: see README.md.
  skip_credentials_validation = var.offline
  skip_requesting_account_id  = var.offline
  skip_metadata_api_check     = var.offline
}

variable "offline" {
  type    = bool
  default = false
}

variable "region" {
  type    = string
  default = "ca-central-1"
}

# Certificates for the two load balancers. These defaults are placeholders, good enough for a plan.
variable "public_certificate_arn" {
  type    = string
  default = "arn:aws:acm:ca-central-1:123456789012:certificate/00000000-0000-0000-0000-000000000001"
}

variable "internal_certificate_arn" {
  type    = string
  default = "arn:aws:acm:ca-central-1:123456789012:certificate/00000000-0000-0000-0000-000000000002"
}

locals {
  # A placeholder image; pin a digest in a real system.
  image = "public.ecr.aws/nginx/nginx:stable"
  port  = 8443
  zones = { a = "${var.region}a", b = "${var.region}b" }
}

# --- Network ---------------------------------------------------------------

resource "aws_vpc" "shop" {
  cidr_block           = "10.40.0.0/16"
  enable_dns_hostnames = true
}

resource "aws_subnet" "public" {
  for_each          = local.zones
  vpc_id            = aws_vpc.shop.id
  availability_zone = each.value
  cidr_block        = each.key == "a" ? "10.40.0.0/24" : "10.40.1.0/24"
}

resource "aws_subnet" "private" {
  for_each          = local.zones
  vpc_id            = aws_vpc.shop.id
  availability_zone = each.value
  cidr_block        = each.key == "a" ? "10.40.10.0/24" : "10.40.11.0/24"
}

resource "aws_internet_gateway" "shop" {
  vpc_id = aws_vpc.shop.id
}

# One NAT gateway, so private tasks can pull images and reach AWS.
resource "aws_eip" "nat" {
  domain = "vpc"
}

resource "aws_nat_gateway" "shop" {
  allocation_id = aws_eip.nat.id
  subnet_id     = aws_subnet.public["a"].id
  depends_on    = [aws_internet_gateway.shop]
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.shop.id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.shop.id
  }
}

resource "aws_route_table" "private" {
  vpc_id = aws_vpc.shop.id

  route {
    cidr_block     = "0.0.0.0/0"
    nat_gateway_id = aws_nat_gateway.shop.id
  }
}

resource "aws_route_table_association" "public" {
  for_each       = aws_subnet.public
  subnet_id      = each.value.id
  route_table_id = aws_route_table.public.id
}

resource "aws_route_table_association" "private" {
  for_each       = aws_subnet.private
  subnet_id      = each.value.id
  route_table_id = aws_route_table.private.id
}

# --- Who may connect to what -----------------------------------------------

resource "aws_security_group" "shop" {
  for_each = toset(["public-lb", "web", "internal-lb", "api", "notifier", "db"])
  name     = "shop-${each.key}"
  vpc_id   = aws_vpc.shop.id
}

# Anyone may reach the public load balancer over HTTPS.
resource "aws_vpc_security_group_ingress_rule" "public_https" {
  security_group_id = aws_security_group.shop["public-lb"].id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

resource "aws_vpc_security_group_ingress_rule" "inside" {
  for_each = {
    web-from-public-lb   = { to = "web", from = "public-lb", port = local.port }
    internal-lb-from-web = { to = "internal-lb", from = "web", port = 443 }
    internal-lb-from-api = { to = "internal-lb", from = "api", port = 443 }
    api-from-internal-lb = { to = "api", from = "internal-lb", port = local.port }
    notifier-from-lb     = { to = "notifier", from = "internal-lb", port = local.port }
    db-from-api          = { to = "db", from = "api", port = 5432 }
  }
  security_group_id            = aws_security_group.shop[each.value.to].id
  referenced_security_group_id = aws_security_group.shop[each.value.from].id
  ip_protocol                  = "tcp"
  from_port                    = each.value.port
  to_port                      = each.value.port
}

resource "aws_vpc_security_group_egress_rule" "all" {
  for_each          = toset(["public-lb", "web", "internal-lb", "api", "notifier"])
  security_group_id = aws_security_group.shop[each.key].id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "-1"
}

# --- Load balancers --------------------------------------------------------

resource "aws_lb" "public" {
  name            = "shop-public"
  internal        = false # the one thing on the internet
  subnets         = [for s in aws_subnet.public : s.id]
  security_groups = [aws_security_group.shop["public-lb"].id]
  depends_on      = [aws_internet_gateway.shop]
}

resource "aws_lb" "internal" {
  name            = "shop-internal"
  internal        = true
  subnets         = [for s in aws_subnet.private : s.id]
  security_groups = [aws_security_group.shop["internal-lb"].id]
}

resource "aws_lb_target_group" "app" {
  for_each    = toset(["web", "api", "notifier"])
  name        = "shop-${each.key}"
  port        = local.port
  protocol    = "HTTPS"
  target_type = "ip"
  vpc_id      = aws_vpc.shop.id

  # Without this the health check speaks HTTP to the HTTPS port.
  health_check {
    protocol = "HTTPS"
  }
}

resource "aws_lb_listener" "public" {
  load_balancer_arn = aws_lb.public.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = var.public_certificate_arn

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.app["web"].arn
  }
}

resource "aws_lb_listener" "internal" {
  load_balancer_arn = aws_lb.internal.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = var.internal_certificate_arn

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.app["api"].arn
  }
}

resource "aws_lb_listener_rule" "notifier" {
  listener_arn = aws_lb_listener.internal.arn

  condition {
    host_header {
      values = ["notifier.shop.internal"]
    }
  }

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.app["notifier"].arn
  }
}

# Private names for the internal load balancer; the internal certificate must cover them.
resource "aws_route53_zone" "internal" {
  name = "shop.internal"

  vpc {
    vpc_id = aws_vpc.shop.id
  }
}

resource "aws_route53_record" "internal" {
  for_each = toset(["api", "notifier"])
  zone_id  = aws_route53_zone.internal.zone_id
  name     = "${each.key}.shop.internal"
  type     = "A"

  alias {
    name                   = aws_lb.internal.dns_name
    zone_id                = aws_lb.internal.zone_id
    evaluate_target_health = true
  }
}

# --- Database --------------------------------------------------------------

resource "aws_db_subnet_group" "shop" {
  name       = "shop"
  subnet_ids = [for s in aws_subnet.private : s.id]
}

resource "aws_db_parameter_group" "shop" {
  name   = "shop-postgres17"
  family = "postgres17"

  parameter {
    name  = "rds.force_ssl"
    value = "1"
  }
}

resource "aws_db_instance" "db" {
  identifier                  = "shop"
  engine                      = "postgres"
  engine_version              = "17"
  instance_class              = "db.t4g.micro"
  allocated_storage           = 20
  db_name                     = "shop"
  username                    = "shop"
  manage_master_user_password = true # kept in Secrets Manager, not in the plan
  db_subnet_group_name        = aws_db_subnet_group.shop.name
  parameter_group_name        = aws_db_parameter_group.shop.name
  vpc_security_group_ids      = [aws_security_group.shop["db"].id]
  publicly_accessible         = false
  storage_encrypted           = true
  deletion_protection         = true
  final_snapshot_identifier   = "shop-final"
}

# --- File storage ----------------------------------------------------------

resource "aws_s3_bucket" "files" {
  bucket_prefix = "shop-files-"
}

resource "aws_s3_bucket" "source" {
  bucket_prefix = "shop-source-"
}

resource "aws_s3_bucket_public_access_block" "shop" {
  for_each                = { files = aws_s3_bucket.files.id, source = aws_s3_bucket.source.id }
  bucket                  = each.value
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "shop" {
  for_each = { files = aws_s3_bucket.files.id, source = aws_s3_bucket.source.id }
  bucket   = each.value

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "aws:kms"
    }
  }
}

# Refuse any request that does not come over TLS.
resource "aws_s3_bucket_policy" "tls" {
  for_each = { files = aws_s3_bucket.files, source = aws_s3_bucket.source }
  bucket   = each.value.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "DenyInsecureTransport"
      Effect    = "Deny"
      Principal = "*"
      Action    = "s3:*"
      Resource  = [each.value.arn, "${each.value.arn}/*"]
      Condition = { Bool = { "aws:SecureTransport" = "false" } }
    }]
  })
}

# --- Identities ------------------------------------------------------------

resource "aws_iam_role" "tasks" {
  for_each = toset(["execution", "web", "api", "notifier"])
  name     = "shop-${each.key}"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "ecs-tasks.amazonaws.com" } }]
  })
}

resource "aws_iam_role_policy_attachment" "execution" {
  role       = aws_iam_role.tasks["execution"].name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

# The API reads and writes files, calls the worker and reads the database password.
resource "aws_iam_role_policy" "api" {
  name = "shop-api"
  role = aws_iam_role.tasks["api"].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["s3:GetObject", "s3:PutObject"], Resource = "${aws_s3_bucket.files.arn}/*" },
      { Effect = "Allow", Action = "lambda:InvokeFunction", Resource = aws_lambda_function.worker.arn },
      { Effect = "Allow", Action = "secretsmanager:GetSecretValue", Resource = aws_db_instance.db.master_user_secret[0].secret_arn },
    ]
  })
}

resource "aws_iam_role" "worker" {
  name = "shop-worker"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "lambda.amazonaws.com" } }]
  })
}

resource "aws_iam_role_policy_attachment" "worker_logs" {
  role       = aws_iam_role.worker.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

resource "aws_iam_role_policy" "worker" {
  name = "shop-worker"
  role = aws_iam_role.worker.id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = ["s3:GetObject", "s3:PutObject"], Resource = "${aws_s3_bucket.files.arn}/*" }]
  })
}

# --- Services --------------------------------------------------------------

resource "aws_ecs_cluster" "shop" {
  name = "shop"
}

locals {
  services = {
    web = { API_URL = "https://api.shop.internal" }
    api = {
      DATABASE_HOST    = aws_db_instance.db.address
      DATABASE_SECRET  = aws_db_instance.db.master_user_secret[0].secret_arn
      DATABASE_SSLMODE = "verify-full" # the image needs the RDS certificate authority
      FILES_BUCKET     = aws_s3_bucket.files.bucket
      NOTIFIER_URL     = "https://notifier.shop.internal"
      WORKER_FUNCTION  = aws_lambda_function.worker.function_name
    }
    notifier = {}
  }
}

resource "aws_ecs_task_definition" "app" {
  for_each                 = local.services
  family                   = "shop-${each.key}"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.tasks["execution"].arn
  task_role_arn            = aws_iam_role.tasks[each.key].arn

  container_definitions = jsonencode([{
    name         = each.key
    image        = local.image
    essential    = true
    portMappings = [{ containerPort = local.port }]
    environment  = [for name, value in each.value : { name = name, value = value }]
  }])
}

resource "aws_ecs_service" "web" {
  name            = "shop-web"
  cluster         = aws_ecs_cluster.shop.id
  task_definition = aws_ecs_task_definition.app["web"].arn
  desired_count   = 2
  launch_type     = "FARGATE"
  depends_on      = [aws_lb_listener.public]

  network_configuration {
    subnets          = [for s in aws_subnet.private : s.id]
    security_groups  = [aws_security_group.shop["web"].id]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.app["web"].arn
    container_name   = "web"
    container_port   = local.port
  }
}

resource "aws_ecs_service" "api" {
  name            = "shop-api"
  cluster         = aws_ecs_cluster.shop.id
  task_definition = aws_ecs_task_definition.app["api"].arn
  desired_count   = 2
  launch_type     = "FARGATE"
  depends_on      = [aws_lb_listener.internal]

  network_configuration {
    subnets          = [for s in aws_subnet.private : s.id]
    security_groups  = [aws_security_group.shop["api"].id]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.app["api"].arn
    container_name   = "api"
    container_port   = local.port
  }
}

resource "aws_ecs_service" "notifier" {
  name            = "shop-notifier"
  cluster         = aws_ecs_cluster.shop.id
  task_definition = aws_ecs_task_definition.app["notifier"].arn
  desired_count   = 1
  launch_type     = "FARGATE"
  depends_on      = [aws_lb_listener_rule.notifier]

  network_configuration {
    subnets          = [for s in aws_subnet.private : s.id]
    security_groups  = [aws_security_group.shop["notifier"].id]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.app["notifier"].arn
    container_name   = "notifier"
    container_port   = local.port
  }
}

# --- Upload processing (function) ------------------------------------------

resource "aws_lambda_function" "worker" {
  function_name = "shop-worker"
  role          = aws_iam_role.worker.arn
  runtime       = "nodejs22.x"
  handler       = "index.process"
  s3_bucket     = aws_s3_bucket.source.id
  s3_key        = "worker.zip" # not included: there is no application code

  environment {
    variables = { FILES_BUCKET = aws_s3_bucket.files.bucket }
  }
}
