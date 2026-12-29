# The claims platform on Azure. See ../README.md. A plan creates nothing; `apply` would cost money.
terraform {
  required_providers {
    azurerm = { source = "hashicorp/azurerm", version = "~> 5.0" }
    random  = { source = "hashicorp/random", version = "~> 3.0" }
  }
}

provider "azurerm" {
  features {}
  resource_provider_registrations = "none"
}

variable "location" {
  type    = string
  default = "canadacentral"
}

variable "tenant_id" {
  type        = string
  description = "The Entra tenant of the key vault."
}

locals {
  # Each database and the one service that signs in to it.
  databases = { claims = "claims-api", policy = "policy-api", ledger = "payment-api", fraud = "fraud-api" }
  # The internal load balancer of each workload in ../k8s.
  addresses = {
    portal       = "10.40.31.10"
    backoffice   = "10.40.31.11"
    claims-api   = "10.40.31.12"
    policy-api   = "10.40.31.13"
    document-api = "10.40.31.14"
    payment-api  = "10.40.31.15"
    fraud-api    = "10.40.31.16"
  }
  services = toset(["claims-api", "policy-api", "document-api", "payment-api", "fraud-api", "notifier"])
  subnets = {
    gateway   = "10.40.0.0/24"
    apim      = "10.40.1.0/24"
    postgres  = "10.40.2.0/24"
    endpoints = "10.40.3.0/24"
    aks       = "10.40.16.0/20"
  }
}

resource "random_id" "suffix" {
  byte_length = 3
}

resource "azurerm_resource_group" "claims" {
  name     = "rg-claims-${random_id.suffix.hex}"
  location = var.location
}

# --- Network ---------------------------------------------------------------

resource "azurerm_virtual_network" "claims" {
  name                = "vnet-claims"
  resource_group_name = azurerm_resource_group.claims.name
  location            = azurerm_resource_group.claims.location
  address_space       = ["10.40.0.0/16"]
}

resource "azurerm_subnet" "subnet" {
  for_each             = local.subnets
  name                 = "snet-${each.key}"
  resource_group_name  = azurerm_resource_group.claims.name
  virtual_network_name = azurerm_virtual_network.claims.name
  address_prefixes     = [each.value]

  dynamic "delegation" {
    for_each = each.key == "postgres" ? [1] : []
    content {
      name = "postgres"
      service_delegation {
        name    = "Microsoft.DBforPostgreSQL/flexibleServers"
        actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
      }
    }
  }
}

# The internet reaches the gateway on 443 and nothing else. The second rule is Azure's own control traffic.
resource "azurerm_network_security_group" "gateway" {
  name                = "nsg-gateway"
  resource_group_name = azurerm_resource_group.claims.name
  location            = azurerm_resource_group.claims.location

  security_rule {
    name                       = "https-from-internet"
    priority                   = 100
    direction                  = "Inbound"
    access                     = "Allow"
    protocol                   = "Tcp"
    source_address_prefix      = "Internet"
    source_port_range          = "*"
    destination_address_prefix = "*"
    destination_port_range     = "443"
  }

  security_rule {
    name                       = "gateway-manager"
    priority                   = 110
    direction                  = "Inbound"
    access                     = "Allow"
    protocol                   = "Tcp"
    source_address_prefix      = "GatewayManager"
    source_port_range          = "*"
    destination_address_prefix = "*"
    destination_port_range     = "65200-65535"
  }
}

resource "azurerm_subnet_network_security_group_association" "gateway" {
  subnet_id                 = azurerm_subnet.subnet["gateway"].id
  network_security_group_id = azurerm_network_security_group.gateway.id
}

# --- Edge ------------------------------------------------------------------

resource "azurerm_public_ip" "gateway" {
  name                = "pip-gateway"
  resource_group_name = azurerm_resource_group.claims.name
  location            = azurerm_resource_group.claims.location
  allocation_method   = "Static"
  sku                 = "Standard"
}

resource "azurerm_user_assigned_identity" "gateway" {
  name                = "id-gateway"
  resource_group_name = azurerm_resource_group.claims.name
  location            = azurerm_resource_group.claims.location
}

variable "certificate_secret_id" {
  type        = string
  description = "The id of the Key Vault secret holding the gateway's certificate, which you put in the vault."
}

resource "azurerm_web_application_firewall_policy" "edge" {
  name                = "waf-claims"
  resource_group_name = azurerm_resource_group.claims.name
  location            = azurerm_resource_group.claims.location

  managed_rules {
    managed_rule_set {
      type    = "OWASP"
      version = "3.2"
    }
  }
}

resource "azurerm_application_gateway" "edge" {
  name                = "agw-claims"
  resource_group_name = azurerm_resource_group.claims.name
  location            = azurerm_resource_group.claims.location
  firewall_policy_id  = azurerm_web_application_firewall_policy.edge.id

  sku {
    name     = "WAF_v2"
    tier     = "WAF_v2"
    capacity = 1
  }

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.gateway.id]
  }

  gateway_ip_configuration {
    name      = "subnet"
    subnet_id = azurerm_subnet.subnet["gateway"].id
  }

  frontend_ip_configuration {
    name                 = "public"
    public_ip_address_id = azurerm_public_ip.gateway.id
  }

  frontend_port {
    name = "https"
    port = 443
  }

  ssl_certificate {
    name                = "claims"
    key_vault_secret_id = var.certificate_secret_id
  }

  ssl_policy {
    policy_type = "Predefined"
    policy_name = "AppGwSslPolicy20220101"
  }

  backend_address_pool {
    name  = "portal"
    fqdns = ["portal.claims.internal"]
  }

  backend_address_pool {
    name  = "backoffice"
    fqdns = ["backoffice.claims.internal"]
  }

  backend_http_settings {
    name                  = "https"
    protocol              = "Https"
    port                  = 443
    cookie_based_affinity = "Disabled"
  }

  http_listener {
    name                           = "https"
    frontend_ip_configuration_name = "public"
    frontend_port_name             = "https"
    protocol                       = "Https"
    ssl_certificate_name           = "claims"
  }

  url_path_map {
    name                               = "apps"
    default_backend_address_pool_name  = "portal"
    default_backend_http_settings_name = "https"

    path_rule {
      name                       = "backoffice"
      paths                      = ["/backoffice/*"]
      backend_address_pool_name  = "backoffice"
      backend_http_settings_name = "https"
    }
  }

  request_routing_rule {
    name               = "apps"
    priority           = 100
    rule_type          = "PathBasedRouting"
    http_listener_name = "https"
    url_path_map_name  = "apps"
  }
}

# Inside the virtual network only: the portal and the back office call it, the internet cannot.
resource "azurerm_api_management" "apim" {
  name                 = "apim-claims-${random_id.suffix.hex}"
  resource_group_name  = azurerm_resource_group.claims.name
  location             = azurerm_resource_group.claims.location
  publisher_name       = "Example Insurance"
  publisher_email      = "apis@example.invalid"
  sku_name             = "Developer_1"
  virtual_network_type = "Internal"

  virtual_network_configuration {
    subnet_id = azurerm_subnet.subnet["apim"].id
  }

  security {
    frontend_ssl30_enabled = false
    frontend_tls10_enabled = false
    frontend_tls11_enabled = false
  }
}

resource "azurerm_api_management_api" "claims" {
  for_each            = setsubtract(local.services, ["notifier"])
  name                = each.key
  resource_group_name = azurerm_resource_group.claims.name
  api_management_name = azurerm_api_management.apim.name
  revision            = "1"
  display_name        = each.key
  path                = each.key
  protocols           = ["https"]
  service_url         = "https://${each.key}.${azurerm_private_dns_zone.apps.name}"
}

# --- Cluster ---------------------------------------------------------------

resource "azurerm_log_analytics_workspace" "logs" {
  name                = "log-claims"
  resource_group_name = azurerm_resource_group.claims.name
  location            = azurerm_resource_group.claims.location
  retention_in_days   = 90
}

resource "azurerm_kubernetes_cluster" "aks" {
  name                      = "aks-claims"
  resource_group_name       = azurerm_resource_group.claims.name
  location                  = azurerm_resource_group.claims.location
  dns_prefix                = "claims"
  private_cluster_enabled   = true
  oidc_issuer_enabled       = true
  workload_identity_enabled = true
  local_account_disabled    = true

  azure_active_directory_role_based_access_control {
    azure_rbac_enabled = true
    tenant_id          = var.tenant_id
  }

  # The pool below is the one that is sized; nothing is added automatically.
  node_provisioning_profile {
    mode = "Manual"
  }

  default_node_pool {
    name           = "default"
    node_count     = 2
    vm_size        = "Standard_D2s_v5"
    vnet_subnet_id = azurerm_subnet.subnet["aks"].id
  }

  identity {
    type = "SystemAssigned"
  }

  # Enforces the network policies in ../k8s.
  network_profile {
    network_plugin = "azure"
    network_policy = "azure"
    service_cidr   = "10.41.0.0/16"
    dns_service_ip = "10.41.0.10"
  }

  oms_agent {
    log_analytics_workspace_id = azurerm_log_analytics_workspace.logs.id
  }
}

# Each service signs in to Azure as itself.
resource "azurerm_user_assigned_identity" "service" {
  for_each            = local.services
  name                = "id-${each.key}"
  resource_group_name = azurerm_resource_group.claims.name
  location            = azurerm_resource_group.claims.location
}

resource "azurerm_federated_identity_credential" "service" {
  for_each                  = local.services
  name                      = "aks"
  user_assigned_identity_id = azurerm_user_assigned_identity.service[each.key].id
  audience                  = ["api://AzureADTokenExchange"]
  issuer                    = azurerm_kubernetes_cluster.aks.oidc_issuer_url
  subject                   = "system:serviceaccount:claims-platform:${each.key}"
}

# --- Data ------------------------------------------------------------------

resource "azurerm_private_dns_zone" "db" {
  name                = "claims.private.postgres.database.azure.com"
  resource_group_name = azurerm_resource_group.claims.name
}

resource "azurerm_private_dns_zone_virtual_network_link" "db" {
  name                = "db-to-vnet"
  private_dns_zone_id = azurerm_private_dns_zone.db.id
  virtual_network_id  = azurerm_virtual_network.claims.id
}

resource "azurerm_postgresql_flexible_server" "db" {
  for_each                      = local.databases
  name                          = "psql-${each.key}-${random_id.suffix.hex}"
  resource_group_name           = azurerm_resource_group.claims.name
  location                      = azurerm_resource_group.claims.location
  version                       = "16"
  sku_name                      = "B_Standard_B1ms"
  storage_mb                    = 32768
  zone                          = "1"
  delegated_subnet_id           = azurerm_subnet.subnet["postgres"].id
  private_dns_zone_id           = azurerm_private_dns_zone.db.id
  public_network_access_enabled = false

  # No passwords: a service signs in with its own identity.
  authentication {
    active_directory_auth_enabled = true
    password_auth_enabled         = false
    tenant_id                     = var.tenant_id
  }

  depends_on = [azurerm_private_dns_zone_virtual_network_link.db]
}

resource "azurerm_postgresql_flexible_server_active_directory_administrator" "service" {
  for_each            = local.databases
  server_name         = azurerm_postgresql_flexible_server.db[each.key].name
  resource_group_name = azurerm_resource_group.claims.name
  tenant_id           = var.tenant_id
  object_id           = azurerm_user_assigned_identity.service[each.value].principal_id
  principal_name      = azurerm_user_assigned_identity.service[each.value].name
  principal_type      = "ServicePrincipal"
}

resource "azurerm_postgresql_flexible_server_configuration" "require_tls" {
  for_each  = local.databases
  name      = "require_secure_transport"
  server_id = azurerm_postgresql_flexible_server.db[each.key].id
  value     = "on"
}

resource "azurerm_postgresql_flexible_server_configuration" "tls_version" {
  for_each  = local.databases
  name      = "ssl_min_protocol_version"
  server_id = azurerm_postgresql_flexible_server.db[each.key].id
  value     = "TLSv1.2"
}

resource "azurerm_storage_account" "documents" {
  name                            = "stclaims${random_id.suffix.hex}"
  resource_group_name             = azurerm_resource_group.claims.name
  location                        = azurerm_resource_group.claims.location
  account_tier                    = "Standard"
  account_replication_type        = "ZRS"
  https_traffic_only_enabled      = true
  min_tls_version                 = "TLS1_2"
  public_network_access           = "Disabled"
  allow_nested_items_to_be_public = false
  shared_access_key_enabled       = false
}

resource "azurerm_servicebus_namespace" "bus" {
  name                          = "sb-claims-${random_id.suffix.hex}"
  resource_group_name           = azurerm_resource_group.claims.name
  location                      = azurerm_resource_group.claims.location
  sku                           = "Premium"
  capacity                      = 1
  premium_messaging_partitions  = 1
  public_network_access_enabled = false
  local_auth_enabled            = false
  minimum_tls_version           = "1.2"
}

resource "azurerm_key_vault" "vault" {
  name                          = "kv-claims-${random_id.suffix.hex}"
  resource_group_name           = azurerm_resource_group.claims.name
  location                      = azurerm_resource_group.claims.location
  tenant_id                     = var.tenant_id
  sku_name                      = "standard"
  rbac_authorization_enabled    = true
  public_network_access_enabled = false
  purge_protection_enabled      = true
}

locals {
  endpoint_zones = {
    blob      = "privatelink.blob.core.windows.net"
    namespace = "privatelink.servicebus.windows.net"
    vault     = "privatelink.vaultcore.azure.net"
  }
}

resource "azurerm_private_dns_zone" "endpoint" {
  for_each            = local.endpoint_zones
  name                = each.value
  resource_group_name = azurerm_resource_group.claims.name
}

resource "azurerm_private_dns_zone_virtual_network_link" "endpoint" {
  for_each            = local.endpoint_zones
  name                = "${each.key}-to-vnet"
  private_dns_zone_id = azurerm_private_dns_zone.endpoint[each.key].id
  virtual_network_id  = azurerm_virtual_network.claims.id
}

resource "azurerm_private_endpoint" "data" {
  for_each = {
    blob      = azurerm_storage_account.documents.id
    namespace = azurerm_servicebus_namespace.bus.id
    vault     = azurerm_key_vault.vault.id
  }
  name                = "pe-${each.key}"
  resource_group_name = azurerm_resource_group.claims.name
  location            = azurerm_resource_group.claims.location
  subnet_id           = azurerm_subnet.subnet["endpoints"].id

  private_dns_zone_group {
    name                 = "default"
    private_dns_zone_ids = [azurerm_private_dns_zone.endpoint[each.key].id]
  }

  private_service_connection {
    name                           = each.key
    private_connection_resource_id = each.value
    subresource_names              = [each.key]
    is_manual_connection           = false
  }
}

# --- Who may use what ------------------------------------------------------
# The grants the connections in the design need, and no others. Databases are above.

resource "azurerm_role_assignment" "documents" {
  scope                = azurerm_storage_account.documents.id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = azurerm_user_assigned_identity.service["document-api"].principal_id
}

resource "azurerm_role_assignment" "bus_send" {
  for_each             = toset(["claims-api", "payment-api", "fraud-api"])
  scope                = azurerm_servicebus_namespace.bus.id
  role_definition_name = "Azure Service Bus Data Sender"
  principal_id         = azurerm_user_assigned_identity.service[each.key].principal_id
}

resource "azurerm_role_assignment" "bus_receive" {
  scope                = azurerm_servicebus_namespace.bus.id
  role_definition_name = "Azure Service Bus Data Receiver"
  principal_id         = azurerm_user_assigned_identity.service["notifier"].principal_id
}

resource "azurerm_role_assignment" "payment_secrets" {
  scope                = azurerm_key_vault.vault.id
  role_definition_name = "Key Vault Secrets User"
  principal_id         = azurerm_user_assigned_identity.service["payment-api"].principal_id
}

resource "azurerm_role_assignment" "gateway_certificate" {
  scope                = azurerm_key_vault.vault.id
  role_definition_name = "Key Vault Secrets User"
  principal_id         = azurerm_user_assigned_identity.gateway.principal_id
}

# --- Names inside the virtual network ----------------------------------------

resource "azurerm_private_dns_zone" "apps" {
  name                = "claims.internal"
  resource_group_name = azurerm_resource_group.claims.name
}

resource "azurerm_private_dns_a_record" "apps" {
  for_each            = local.addresses
  name                = each.key
  private_dns_zone_id = azurerm_private_dns_zone.apps.id
  ttl                 = 300
  records             = [each.value]
}

# An API Management service inside the network has no public name.
resource "azurerm_private_dns_zone" "apim" {
  name                = "azure-api.net"
  resource_group_name = azurerm_resource_group.claims.name
}

resource "azurerm_private_dns_a_record" "apim" {
  name                = azurerm_api_management.apim.name
  private_dns_zone_id = azurerm_private_dns_zone.apim.id
  ttl                 = 300
  records             = azurerm_api_management.apim.private_ip_addresses
}

resource "azurerm_private_dns_zone_virtual_network_link" "names" {
  for_each            = { apps = azurerm_private_dns_zone.apps.id, apim = azurerm_private_dns_zone.apim.id }
  name                = "${each.key}-to-vnet"
  private_dns_zone_id = each.value
  virtual_network_id  = azurerm_virtual_network.claims.id
}

# What API Management needs on its subnet when it is inside a network.
resource "azurerm_network_security_group" "apim" {
  name                = "nsg-apim"
  resource_group_name = azurerm_resource_group.claims.name
  location            = azurerm_resource_group.claims.location

  security_rule {
    name                       = "management"
    priority                   = 100
    direction                  = "Inbound"
    access                     = "Allow"
    protocol                   = "Tcp"
    source_address_prefix      = "ApiManagement"
    source_port_range          = "*"
    destination_address_prefix = "VirtualNetwork"
    destination_port_range     = "3443"
  }

  security_rule {
    name                       = "load-balancer"
    priority                   = 110
    direction                  = "Inbound"
    access                     = "Allow"
    protocol                   = "Tcp"
    source_address_prefix      = "AzureLoadBalancer"
    source_port_range          = "*"
    destination_address_prefix = "VirtualNetwork"
    destination_port_range     = "6390"
  }
}

resource "azurerm_subnet_network_security_group_association" "apim" {
  subnet_id                 = azurerm_subnet.subnet["apim"].id
  network_security_group_id = azurerm_network_security_group.apim.id
}

# --- What the cluster itself needs -------------------------------------------

# To create internal load balancers in a subnet of ours.
resource "azurerm_role_assignment" "cluster_network" {
  scope                = azurerm_subnet.subnet["aks"].id
  role_definition_name = "Network Contributor"
  principal_id         = azurerm_kubernetes_cluster.aks.identity[0].principal_id
}

resource "azurerm_container_registry" "images" {
  name                = "crclaims${random_id.suffix.hex}"
  resource_group_name = azurerm_resource_group.claims.name
  location            = azurerm_resource_group.claims.location
  sku                 = "Standard"
  admin_enabled       = false
}

resource "azurerm_role_assignment" "cluster_images" {
  scope                = azurerm_container_registry.images.id
  role_definition_name = "AcrPull"
  principal_id         = azurerm_kubernetes_cluster.aks.kubelet_identity[0].object_id
}

# --- Where messages and documents go -----------------------------------------

resource "azurerm_servicebus_queue" "notifications" {
  name         = "notifications"
  namespace_id = azurerm_servicebus_namespace.bus.id
}

resource "azurerm_storage_container" "claims" {
  name                  = "claim-documents"
  storage_account_id    = azurerm_storage_account.documents.id
  container_access_type = "private"
}
