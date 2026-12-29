# A generic application on Azure: web frontend, API backend, PostgreSQL database, file storage,
# a function that processes uploads and a container that sends notifications.
# See README.md. A plan creates nothing; `apply` would create resources that cost money.
terraform {
  required_providers {
    azurerm = { source = "hashicorp/azurerm", version = "~> 5.0" }
    random  = { source = "hashicorp/random", version = "~> 3.0" }
  }
}

provider "azurerm" {
  features {}
  # The subscription comes from ARM_SUBSCRIPTION_ID. Nothing is registered on it by a plan.
  resource_provider_registrations = "none"
}

variable "location" {
  type    = string
  default = "canadacentral"
}

resource "random_id" "suffix" {
  byte_length = 3
}

resource "random_password" "db" {
  length = 32
}

resource "azurerm_resource_group" "shop" {
  name     = "rg-shop-${random_id.suffix.hex}"
  location = var.location
}

# --- Network ---------------------------------------------------------------

resource "azurerm_virtual_network" "shop" {
  name                = "vnet-shop"
  resource_group_name = azurerm_resource_group.shop.name
  location            = azurerm_resource_group.shop.location
  address_space       = ["10.20.0.0/16"]
}

# The subnet the API and the worker send their traffic from.
resource "azurerm_subnet" "apps" {
  name                 = "snet-apps"
  resource_group_name  = azurerm_resource_group.shop.name
  virtual_network_name = azurerm_virtual_network.shop.name
  address_prefixes     = ["10.20.1.0/24"]

  service_endpoint {
    service = "Microsoft.Web"
  }

  delegation {
    name = "web-apps"
    service_delegation {
      name    = "Microsoft.Web/serverFarms"
      actions = ["Microsoft.Network/virtualNetworks/subnets/action"]
    }
  }
}

# The web frontend has a subnet to itself: whatever shares one is let in wherever it is.
resource "azurerm_subnet" "web" {
  name                 = "snet-web"
  resource_group_name  = azurerm_resource_group.shop.name
  virtual_network_name = azurerm_virtual_network.shop.name
  address_prefixes     = ["10.20.4.0/24"]

  service_endpoint {
    service = "Microsoft.Web"
  }

  delegation {
    name = "web-apps"
    service_delegation {
      name    = "Microsoft.Web/serverFarms"
      actions = ["Microsoft.Network/virtualNetworks/subnets/action"]
    }
  }
}

resource "azurerm_subnet" "db" {
  name                 = "snet-db"
  resource_group_name  = azurerm_resource_group.shop.name
  virtual_network_name = azurerm_virtual_network.shop.name
  address_prefixes     = ["10.20.2.0/24"]

  delegation {
    name = "postgres"
    service_delegation {
      name    = "Microsoft.DBforPostgreSQL/flexibleServers"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }
}

resource "azurerm_private_dns_zone" "db" {
  name                = "shop.private.postgres.database.azure.com"
  resource_group_name = azurerm_resource_group.shop.name
}

resource "azurerm_private_dns_zone_virtual_network_link" "db" {
  name                = "db-to-vnet"
  private_dns_zone_id = azurerm_private_dns_zone.db.id
  virtual_network_id  = azurerm_virtual_network.shop.id
}

# --- Database --------------------------------------------------------------

resource "azurerm_postgresql_flexible_server" "db" {
  name                          = "psql-shop-${random_id.suffix.hex}"
  resource_group_name           = azurerm_resource_group.shop.name
  location                      = azurerm_resource_group.shop.location
  version                       = "16"
  sku_name                      = "B_Standard_B1ms"
  storage_mb                    = 32768
  zone                          = "1"
  administrator_login           = "shopadmin"
  administrator_password        = random_password.db.result
  delegated_subnet_id           = azurerm_subnet.db.id
  private_dns_zone_id           = azurerm_private_dns_zone.db.id
  public_network_access_enabled = false

  depends_on = [azurerm_private_dns_zone_virtual_network_link.db]
}

resource "azurerm_postgresql_flexible_server_configuration" "require_tls" {
  name      = "require_secure_transport"
  server_id = azurerm_postgresql_flexible_server.db.id
  value     = "on"
}

resource "azurerm_postgresql_flexible_server_configuration" "tls_version" {
  name      = "ssl_min_protocol_version"
  server_id = azurerm_postgresql_flexible_server.db.id
  value     = "TLSv1.2"
}

resource "azurerm_postgresql_flexible_server_database" "shop" {
  name      = "shop"
  server_id = azurerm_postgresql_flexible_server.db.id
}

# --- Applications ----------------------------------------------------------

resource "azurerm_service_plan" "shop" {
  name                = "asp-shop"
  resource_group_name = azurerm_resource_group.shop.name
  location            = azurerm_resource_group.shop.location
  os_type             = "Linux"
  sku_name            = "B1"
}

resource "azurerm_linux_web_app" "api" {
  name                      = "app-shop-api-${random_id.suffix.hex}"
  resource_group_name       = azurerm_resource_group.shop.name
  location                  = azurerm_resource_group.shop.location
  service_plan_id           = azurerm_service_plan.shop.id
  virtual_network_subnet_id = azurerm_subnet.apps.id
  https_only                = true

  # Its identity is how it uses the file storage, which takes no keys.
  identity {
    type = "SystemAssigned"
  }

  site_config {
    # Calls to the worker must leave from the subnet, or the worker's allow rule refuses them.
    vnet_route_all_enabled        = true
    minimum_tls_version           = "1.2"
    ip_restriction_default_action = "Deny"

    # Only traffic from the web frontend's subnet reaches the API.
    ip_restriction {
      name                      = "web-subnet"
      priority                  = 100
      action                    = "Allow"
      virtual_network_subnet_id = azurerm_subnet.web.id
    }

    application_stack {
      node_version = "22-lts"
    }
  }

  app_settings = {
    DATABASE_HOST     = azurerm_postgresql_flexible_server.db.fqdn
    DATABASE_NAME     = azurerm_postgresql_flexible_server_database.shop.name
    DATABASE_USER     = azurerm_postgresql_flexible_server.db.administrator_login
    DATABASE_PASSWORD = random_password.db.result # a real system would use Key Vault or a managed identity
    DATABASE_SSLMODE  = "verify-full"
    FILES_URL         = azurerm_storage_account.files.primary_blob_endpoint
    WORKER_URL        = "https://${azurerm_linux_function_app.worker.default_hostname}"
    NOTIFIER_URL      = "https://${azurerm_container_app.notifier.ingress[0].fqdn}"
  }
}

resource "azurerm_linux_web_app" "web" {
  name                      = "app-shop-web-${random_id.suffix.hex}"
  resource_group_name       = azurerm_resource_group.shop.name
  location                  = azurerm_resource_group.shop.location
  service_plan_id           = azurerm_service_plan.shop.id
  virtual_network_subnet_id = azurerm_subnet.web.id
  https_only                = true

  site_config {
    minimum_tls_version    = "1.2"
    vnet_route_all_enabled = true

    application_stack {
      node_version = "22-lts"
    }
  }

  app_settings = {
    API_URL = "https://${azurerm_linux_web_app.api.default_hostname}"
  }
}

# --- File storage ----------------------------------------------------------

resource "azurerm_storage_account" "files" {
  name                            = "stshop${random_id.suffix.hex}"
  resource_group_name             = azurerm_resource_group.shop.name
  location                        = azurerm_resource_group.shop.location
  account_tier                    = "Standard"
  account_replication_type        = "LRS"
  https_traffic_only_enabled      = true
  min_tls_version                 = "TLS1_2"
  public_network_access           = "Disabled"
  allow_nested_items_to_be_public = false
  shared_access_key_enabled       = false
}

# The storage account is reachable only through a private endpoint in the virtual network.
resource "azurerm_subnet" "endpoints" {
  name                 = "snet-endpoints"
  resource_group_name  = azurerm_resource_group.shop.name
  virtual_network_name = azurerm_virtual_network.shop.name
  address_prefixes     = ["10.20.3.0/24"]
}

resource "azurerm_private_dns_zone" "files" {
  for_each            = toset(["blob", "queue", "table"])
  name                = "privatelink.${each.key}.core.windows.net"
  resource_group_name = azurerm_resource_group.shop.name
}

resource "azurerm_private_dns_zone_virtual_network_link" "files" {
  for_each            = azurerm_private_dns_zone.files
  name                = "${each.key}-to-vnet"
  private_dns_zone_id = each.value.id
  virtual_network_id  = azurerm_virtual_network.shop.id
}

resource "azurerm_private_endpoint" "files" {
  for_each            = azurerm_private_dns_zone.files
  name                = "pe-files-${each.key}"
  resource_group_name = azurerm_resource_group.shop.name
  location            = azurerm_resource_group.shop.location
  subnet_id           = azurerm_subnet.endpoints.id

  private_service_connection {
    name                           = "files-${each.key}"
    private_connection_resource_id = azurerm_storage_account.files.id
    subresource_names              = [each.key]
    is_manual_connection           = false
  }

  private_dns_zone_group {
    name                 = "default"
    private_dns_zone_ids = [each.value.id]
  }
}

# --- Upload processing (function) ------------------------------------------

resource "azurerm_linux_function_app" "worker" {
  name                          = "func-shop-worker-${random_id.suffix.hex}"
  resource_group_name           = azurerm_resource_group.shop.name
  location                      = azurerm_resource_group.shop.location
  service_plan_id               = azurerm_service_plan.shop.id
  storage_account_name          = azurerm_storage_account.files.name
  storage_uses_managed_identity = true
  virtual_network_subnet_id     = azurerm_subnet.apps.id
  https_only                    = true

  identity {
    type = "SystemAssigned"
  }

  site_config {
    always_on                     = true
    minimum_tls_version           = "1.2"
    vnet_route_all_enabled        = true
    ip_restriction_default_action = "Deny"

    ip_restriction {
      name                      = "apps-subnet"
      priority                  = 100
      action                    = "Allow"
      virtual_network_subnet_id = azurerm_subnet.apps.id
    }

    application_stack {
      node_version = "22"
    }
  }
}

resource "azurerm_role_assignment" "worker_files" {
  for_each             = toset(["Storage Blob Data Owner", "Storage Queue Data Contributor", "Storage Table Data Contributor"])
  scope                = azurerm_storage_account.files.id
  role_definition_name = each.key
  principal_id         = azurerm_linux_function_app.worker.identity[0].principal_id
}

resource "azurerm_role_assignment" "api_files" {
  scope                = azurerm_storage_account.files.id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = azurerm_linux_web_app.api.identity[0].principal_id
}

# --- Notifications (container) ---------------------------------------------

resource "azurerm_subnet" "containers" {
  name                 = "snet-containers"
  resource_group_name  = azurerm_resource_group.shop.name
  virtual_network_name = azurerm_virtual_network.shop.name
  address_prefixes     = ["10.20.6.0/23"]

  delegation {
    name = "container-apps"
    service_delegation {
      name    = "Microsoft.App/environments"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }
}

resource "azurerm_container_app_environment" "shop" {
  name                           = "cae-shop"
  resource_group_name            = azurerm_resource_group.shop.name
  location                       = azurerm_resource_group.shop.location
  infrastructure_subnet_id       = azurerm_subnet.containers.id
  internal_load_balancer_enabled = true

  workload_profile {
    name                  = "Consumption"
    workload_profile_type = "Consumption"
  }
}

resource "azurerm_container_app" "notifier" {
  name                         = "ca-shop-notifier"
  resource_group_name          = azurerm_resource_group.shop.name
  container_app_environment_id = azurerm_container_app_environment.shop.id
  revision_mode                = "Single"
  workload_profile_name        = "Consumption"

  template {
    container {
      name   = "notifier"
      image  = "mcr.microsoft.com/k8se/quickstart:latest" # a placeholder; pin a digest in a real system
      cpu    = 0.25
      memory = "0.5Gi"
    }
  }

  # "External" means outside the environment, which is internal: the virtual network only, never the internet.
  ingress {
    target_port                = 80
    external_enabled           = true
    allow_insecure_connections = false

    traffic_weight {
      percentage      = 100
      latest_revision = true
    }
  }
}

# The environment has no public name, so the virtual network needs one for it.
resource "azurerm_private_dns_zone" "containers" {
  name                = azurerm_container_app_environment.shop.default_domain
  resource_group_name = azurerm_resource_group.shop.name
}

resource "azurerm_private_dns_a_record" "containers" {
  name                = "*"
  private_dns_zone_id = azurerm_private_dns_zone.containers.id
  ttl                 = 300
  records             = [azurerm_container_app_environment.shop.static_ip_address]
}

resource "azurerm_private_dns_zone_virtual_network_link" "containers" {
  name                = "containers-to-vnet"
  private_dns_zone_id = azurerm_private_dns_zone.containers.id
  virtual_network_id  = azurerm_virtual_network.shop.id
}
