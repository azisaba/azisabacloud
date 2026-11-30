terraform {
  required_version = ">= 1.4"
  required_providers {
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = "~> 2.30"
    }
  }
}

variable "panel_namespace" {
  type = string
}

variable "service_account_name" {
  type    = string
  default = "azisabacloud"
}

variable "minecraft_namespaces" {
  type    = set(string)
  default = ["minecraft-azisabacloud"]
}

variable "existing_minecraft_namespaces" {
  type        = set(string)
  default     = []
  description = "Already managed namespaces to protect and bind without creating them."
}

variable "game_egress" {
  type        = any
  description = "NetworkPolicy egress rules for DNS and the approved Minecraft/Paper download gateway."
}

variable "panel_ingress" {
  type        = any
  description = "NetworkPolicy ingress rules for the panel HTTPS gateway's backend traffic."
}

variable "panel_egress" {
  type        = any
  description = "NetworkPolicy egress rules for DNS, Kubernetes API, MariaDB, Discord, registries, and workload services."
}

locals {
  namespaces = setunion(var.minecraft_namespaces, var.existing_minecraft_namespaces)
  panel_selector = {
    matchLabels = { "app.kubernetes.io/name" = "azisabacloud" }
  }
}

resource "kubernetes_namespace_v1" "minecraft" {
  for_each = var.minecraft_namespaces
  metadata {
    name = each.key
  }
  lifecycle {
    prevent_destroy = true
  }
}

resource "kubernetes_service_account_v1" "panel" {
  metadata {
    name      = var.service_account_name
    namespace = var.panel_namespace
  }
}

resource "kubernetes_manifest" "panel_role" {
  for_each = local.namespaces
  manifest = {
    apiVersion = "rbac.authorization.k8s.io/v1"
    kind       = "Role"
    metadata = {
      name      = var.service_account_name
      namespace = each.value
    }
    rules = [
      { apiGroups = [""], resources = ["pods", "pods/log"], verbs = ["get"] },
      { apiGroups = [""], resources = ["services", "persistentvolumeclaims", "secrets"], verbs = ["get", "create", "delete"] },
      { apiGroups = ["apps"], resources = ["statefulsets", "deployments"], verbs = ["get", "create", "delete"] },
      { apiGroups = ["apps"], resources = ["statefulsets", "statefulsets/scale"], verbs = ["patch"] },
      { apiGroups = ["networking.k8s.io"], resources = ["networkpolicies"], verbs = ["get", "create", "delete"] },
    ]
  }
  depends_on = [kubernetes_namespace_v1.minecraft]
}

resource "kubernetes_manifest" "panel_binding" {
  for_each = local.namespaces
  manifest = {
    apiVersion = "rbac.authorization.k8s.io/v1"
    kind       = "RoleBinding"
    metadata = {
      name      = var.service_account_name
      namespace = each.value
    }
    roleRef = {
      apiGroup = "rbac.authorization.k8s.io"
      kind     = "Role"
      name     = var.service_account_name
    }
    subjects = [{
      kind      = "ServiceAccount"
      name      = var.service_account_name
      namespace = var.panel_namespace
    }]
  }
  depends_on = [kubernetes_manifest.panel_role, kubernetes_service_account_v1.panel]
}

resource "kubernetes_manifest" "deny_workloads" {
  for_each = local.namespaces
  manifest = {
    apiVersion = "networking.k8s.io/v1"
    kind       = "NetworkPolicy"
    metadata = {
      name      = "default-deny"
      namespace = each.value
    }
    spec = { podSelector = {}, policyTypes = ["Ingress", "Egress"] }
  }
  depends_on = [kubernetes_namespace_v1.minecraft]
}

resource "kubernetes_manifest" "game_egress" {
  for_each = local.namespaces
  manifest = {
    apiVersion = "networking.k8s.io/v1"
    kind       = "NetworkPolicy"
    metadata = {
      name      = "minecraft-downloads-and-dns"
      namespace = each.value
    }
    spec = {
      podSelector = { matchLabels = { "azisabacloud.net/component" = "game" } }
      policyTypes = ["Egress"]
      egress      = var.game_egress
    }
  }
  depends_on = [kubernetes_namespace_v1.minecraft]
}

resource "kubernetes_manifest" "panel_network" {
  manifest = {
    apiVersion = "networking.k8s.io/v1"
    kind       = "NetworkPolicy"
    metadata = {
      name      = "azisabacloud-panel"
      namespace = var.panel_namespace
    }
    spec = {
      podSelector = local.panel_selector
      policyTypes = ["Ingress", "Egress"]
      ingress     = var.panel_ingress
      egress      = var.panel_egress
    }
  }
}
