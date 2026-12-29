# resource "azurerm_storage_account" "commented" {}
resource "azurerm_postgresql_flexible_server" "db" {
  name = "shop-db"
}

resource "azurerm_linux_web_app" "api" {
  name = "shop-api"
  app_settings = {
    DB_HOST = azurerm_postgresql_flexible_server.db.fqdn
    NOTE    = "a { brace in a string"
  }
}
