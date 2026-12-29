# A generic application on Google Cloud: web frontend, API backend, PostgreSQL database, file storage,
# a function that processes uploads and a service that sends notifications.
# See README.md. A plan creates nothing; `apply` would create resources that cost money.
terraform {
  required_providers {
    google = { source = "hashicorp/google", version = "~> 8.0" }
    random = { source = "hashicorp/random", version = "~> 3.0" }
  }
}

provider "google" {
  project = var.project
  region  = var.region
}

variable "project" {
  type    = string
  default = "example-project"
}

variable "region" {
  type    = string
  default = "northamerica-northeast1"
}

locals {
  # A placeholder image; pin a digest in a real system.
  image = "us-docker.pkg.dev/cloudrun/container/hello"
}

resource "random_id" "suffix" {
  byte_length = 3
}

resource "random_password" "db" {
  length = 32
}

# --- Network ---------------------------------------------------------------

resource "google_compute_network" "shop" {
  name                    = "vpc-shop"
  auto_create_subnetworks = false
}

# The subnet the services send their traffic from.
resource "google_compute_subnetwork" "apps" {
  name                     = "snet-apps"
  region                   = var.region
  network                  = google_compute_network.shop.id
  ip_cidr_range            = "10.30.1.0/24"
  private_ip_google_access = true
}

# The private range Cloud SQL takes its address from.
resource "google_compute_global_address" "db" {
  name          = "shop-db-range"
  purpose       = "VPC_PEERING"
  address_type  = "INTERNAL"
  prefix_length = 16
  network       = google_compute_network.shop.id
}

resource "google_service_networking_connection" "db" {
  network                 = google_compute_network.shop.id
  service                 = "servicenetworking.googleapis.com"
  reserved_peering_ranges = [google_compute_global_address.db.name]
}

# --- Database --------------------------------------------------------------

resource "google_sql_database_instance" "db" {
  name                = "shop-${random_id.suffix.hex}"
  region              = var.region
  database_version    = "POSTGRES_16"
  deletion_protection = true

  settings {
    # The small tier is not offered in Enterprise Plus, the default for PostgreSQL 16.
    edition = "ENTERPRISE"
    tier    = "db-f1-micro"

    ip_configuration {
      ipv4_enabled    = false
      private_network = google_compute_network.shop.id
      ssl_mode        = "ENCRYPTED_ONLY"
    }
  }

  depends_on = [google_service_networking_connection.db]
}

resource "google_sql_database" "shop" {
  name     = "shop"
  instance = google_sql_database_instance.db.name
}

resource "google_sql_user" "shop" {
  name     = "shop"
  instance = google_sql_database_instance.db.name
  password = random_password.db.result
}

# --- File storage ----------------------------------------------------------

resource "google_storage_bucket" "files" {
  name                        = "shop-files-${random_id.suffix.hex}"
  location                    = var.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
}

# --- Identities ------------------------------------------------------------

# Internal ingress only limits where a call may come from. Cloud Run and functions also ask who is calling,
# so each caller has its own identity and is granted exactly what it calls. The code has to send an ID token.
resource "google_service_account" "web" {
  account_id = "shop-web"
}

resource "google_service_account" "api" {
  account_id = "shop-api"
}

resource "google_service_account" "worker" {
  account_id = "shop-worker"
}

# --- Services --------------------------------------------------------------

resource "google_cloud_run_v2_service" "api" {
  name     = "shop-api"
  location = var.region
  ingress  = "INGRESS_TRAFFIC_INTERNAL_ONLY"

  template {
    service_account = google_service_account.api.email

    containers {
      image = local.image

      env {
        name  = "NOTIFIER_URL"
        value = google_cloud_run_v2_service.notifier.uri
      }
      env {
        name  = "WORKER_URL"
        value = google_cloudfunctions2_function.worker.service_config[0].uri
      }
      env {
        name  = "DATABASE_CA"
        value = google_sql_database_instance.db.server_ca_cert[0].cert
      }
      env {
        name  = "DATABASE_HOST"
        value = google_sql_database_instance.db.private_ip_address
      }
      env {
        name  = "DATABASE_PASSWORD"
        value = random_password.db.result # a real system would use Secret Manager
      }
      env {
        name  = "DATABASE_SSLMODE"
        value = "verify-ca"
      }
      env {
        name  = "FILES_BUCKET"
        value = google_storage_bucket.files.name
      }
    }

    vpc_access {
      egress = "ALL_TRAFFIC"
      network_interfaces {
        network    = google_compute_network.shop.id
        subnetwork = google_compute_subnetwork.apps.id
      }
    }
  }
}

resource "google_cloud_run_v2_service" "web" {
  name     = "shop-web"
  location = var.region
  ingress  = "INGRESS_TRAFFIC_ALL"

  template {
    service_account = google_service_account.web.email

    containers {
      image = local.image

      env {
        name  = "API_URL"
        value = google_cloud_run_v2_service.api.uri
      }
    }

    # Traffic to the API leaves through the network, so the API sees it as internal.
    vpc_access {
      egress = "ALL_TRAFFIC"
      network_interfaces {
        network    = google_compute_network.shop.id
        subnetwork = google_compute_subnetwork.apps.id
      }
    }
  }
}

# The web frontend is the one part anyone may call.
resource "google_cloud_run_v2_service_iam_member" "web_public" {
  name     = google_cloud_run_v2_service.web.name
  location = var.region
  role     = "roles/run.invoker"
  member   = "allUsers"
}

resource "google_cloud_run_v2_service" "notifier" {
  name     = "shop-notifier"
  location = var.region
  ingress  = "INGRESS_TRAFFIC_INTERNAL_ONLY"

  template {
    containers {
      image = local.image
    }
  }
}

# --- Who may call and read what ----------------------------------------------

resource "google_cloud_run_v2_service_iam_member" "web_calls_api" {
  name     = google_cloud_run_v2_service.api.name
  location = var.region
  role     = "roles/run.invoker"
  member   = google_service_account.web.member
}

resource "google_cloud_run_v2_service_iam_member" "api_calls_notifier" {
  name     = google_cloud_run_v2_service.notifier.name
  location = var.region
  role     = "roles/run.invoker"
  member   = google_service_account.api.member
}

# A 2nd gen function is served by a Cloud Run service of the same name.
resource "google_cloud_run_v2_service_iam_member" "api_calls_worker" {
  name     = google_cloudfunctions2_function.worker.name
  location = var.region
  role     = "roles/run.invoker"
  member   = google_service_account.api.member
}

resource "google_storage_bucket_iam_member" "api_files" {
  bucket = google_storage_bucket.files.name
  role   = "roles/storage.objectUser"
  member = google_service_account.api.member
}

resource "google_storage_bucket_iam_member" "worker_files" {
  bucket = google_storage_bucket.files.name
  role   = "roles/storage.objectUser"
  member = google_service_account.worker.member
}

# --- Upload processing (function) ------------------------------------------

resource "google_storage_bucket" "source" {
  name                        = "shop-source-${random_id.suffix.hex}"
  location                    = var.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
}

resource "google_cloudfunctions2_function" "worker" {
  name     = "shop-worker"
  location = var.region

  build_config {
    runtime     = "nodejs22"
    entry_point = "process"
    source {
      storage_source {
        bucket = google_storage_bucket.source.name
        object = "worker.zip" # not included: there is no application code
      }
    }
  }

  service_config {
    ingress_settings      = "ALLOW_INTERNAL_ONLY"
    service_account_email = google_service_account.worker.email
    environment_variables = {
      FILES_BUCKET = google_storage_bucket.files.name
    }
  }
}
