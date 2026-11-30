variable "backend_image" {
  type        = string
  default     = null
  description = "Backend image for the API and worker. Leave null when deployments are managed separately."
}

variable "backend_config_map" {
  type        = string
  default     = "azisabacloud"
  description = "Existing ConfigMap with backend settings and catalog.json."
}

variable "backend_secret" {
  type        = string
  default     = "azisabacloud"
  description = "Existing Secret with DATABASE_URL and DISCORD_CLIENT_SECRET."
}

locals {
  backend_processes = var.backend_image == null ? {} : {
    api    = "api"
    worker = "worker"
  }
}

resource "kubernetes_manifest" "backend" {
  for_each = local.backend_processes
  manifest = {
    apiVersion = "apps/v1"
    kind       = "Deployment"
    metadata = {
      name      = "azisabacloud-${each.key}"
      namespace = var.panel_namespace
    }
    spec = {
      replicas = 1
      selector = {
        matchLabels = merge(local.panel_selector.matchLabels, { "app.kubernetes.io/component" = each.key })
      }
      template = {
        metadata = {
          labels = merge(local.panel_selector.matchLabels, { "app.kubernetes.io/component" = each.key })
        }
        spec = {
          serviceAccountName = var.service_account_name
          containers = [{
            name  = each.key
            image = var.backend_image
            envFrom = [
              { configMapRef = { name = var.backend_config_map } },
              { secretRef = { name = var.backend_secret } },
            ]
            env = [
              { name = "PROCESS_MODE", value = each.key },
              { name = "CATALOG_FILE", value = "/catalog/catalog.json" },
              { name = "PORT", value = "3000" },
            ]
            ports = each.key == "api" ? [{ name = "http", containerPort = 3000 }] : []
            volumeMounts = [{
              name      = "catalog"
              mountPath = "/catalog"
              readOnly  = true
            }]
          }]
          volumes = [{
            name = "catalog"
            configMap = {
              name  = var.backend_config_map
              items = [{ key = "catalog.json", path = "catalog.json" }]
            }
          }]
        }
      }
    }
  }
  depends_on = [kubernetes_manifest.panel_binding, kubernetes_manifest.panel_network]
}

resource "kubernetes_service_v1" "api" {
  count = var.backend_image == null ? 0 : 1
  metadata {
    name      = "azisabacloud-api"
    namespace = var.panel_namespace
  }
  spec {
    selector = merge(local.panel_selector.matchLabels, { "app.kubernetes.io/component" = "api" })
    port {
      name        = "http"
      port        = 3000
      target_port = "http"
    }
  }
}
