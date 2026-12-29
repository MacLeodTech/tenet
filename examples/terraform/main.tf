# A sample to plan without a cloud account: the keys are fake and nothing is ever applied.
terraform {
  required_providers {
    aws    = { source = "hashicorp/aws", version = "~> 6.0" }
    random = { source = "hashicorp/random", version = "~> 3.0" }
  }
}

provider "aws" {
  region                      = "ca-central-1"
  access_key                  = "not-a-real-key"
  secret_key                  = "not-a-real-key"
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
  skip_region_validation      = true
}

variable "db_password" {
  type      = string
  sensitive = true
  default   = "example-only-password"
}

resource "random_id" "suffix" {
  byte_length = 4
}

resource "aws_db_instance" "orders" {
  identifier          = "orders"
  engine              = "postgres"
  instance_class      = "db.t4g.micro"
  allocated_storage   = 20
  username            = "orders"
  password            = var.db_password
  storage_encrypted   = true
  publicly_accessible = true # the design says it must not be
  skip_final_snapshot = true
}

module "files" {
  source = "./files"
}

resource "aws_s3_bucket" "exports" {
  count  = 2
  bucket = "orders-exports-${count.index}"
}
