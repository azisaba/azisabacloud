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

variable "container_namespaces" {
  type        = set(string)
  default     = ["containers-azisabacloud"]
  description = "Namespaces for containers with the restricted security profile. Pod Security Admission enforces restricted."
}

variable "existing_minecraft_namespaces" {
  type        = set(string)
  default     = []
  description = "Already managed namespaces to protect and bind without creating them."
}

variable "game_egress" {
  type        = any
  description = "NetworkPolicy egress rules for the game network profile: DNS and the approved Minecraft/Paper download gateway."
}

variable "dns_egress" {
  type        = any
  description = "NetworkPolicy egress rules that allow DNS, used by the internet network profile."
}

variable "internet_egress_denied_cidrs" {
  type        = list(string)
  default     = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "169.254.0.0/16"]
  description = "Destinations the internet network profile may not reach."
}

variable "internet_egress_extra_denied_cidrs" {
  type        = list(string)
  default     = []
  description = "Additional denied destinations, such as public node or load balancer addresses and the cluster CIDRs when they are not private."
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
  namespaces = setunion(var.minecraft_namespaces, var.existing_minecraft_namespaces, var.container_namespaces)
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

resource "kubernetes_namespace_v1" "containers" {
  for_each = var.container_namespaces
  metadata {
    name = each.key
    labels = {
      "pod-security.kubernetes.io/enforce" = "restricted"
      "pod-security.kubernetes.io/warn"    = "restricted"
    }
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
      { apiGroups = [""], resources = ["services", "persistentvolumeclaims"], verbs = ["get", "create", "delete"] },
      # patch writes secret environment variables.
      { apiGroups = [""], resources = ["secrets"], verbs = ["get", "create", "delete", "patch"] },
      { apiGroups = ["apps"], resources = ["statefulsets", "deployments"], verbs = ["get", "create", "delete"] },
      # patch replaces Pod templates on start and scales the main StatefulSet.
      { apiGroups = ["apps"], resources = ["statefulsets", "statefulsets/scale", "deployments"], verbs = ["patch"] },
      { apiGroups = ["networking.k8s.io"], resources = ["networkpolicies"], verbs = ["get", "create", "delete"] },
    ]
  }
  depends_on = [kubernetes_namespace_v1.minecraft, kubernetes_namespace_v1.containers]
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
  depends_on = [kubernetes_namespace_v1.minecraft, kubernetes_namespace_v1.containers]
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
      podSelector = { matchLabels = { "azisabacloud.net/network-profile" = "game" } }
      policyTypes = ["Egress"]
      egress      = var.game_egress
    }
  }
  depends_on = [kubernetes_namespace_v1.minecraft, kubernetes_namespace_v1.containers]
}

resource "kubernetes_manifest" "internet_egress" {
  for_each = local.namespaces
  manifest = {
    apiVersion = "networking.k8s.io/v1"
    kind       = "NetworkPolicy"
    metadata = {
      name      = "internet-egress"
      namespace = each.value
    }
    spec = {
      podSelector = { matchLabels = { "azisabacloud.net/network-profile" = "internet" } }
      policyTypes = ["Egress"]
      egress = concat(var.dns_egress, [{
        to = [{
          ipBlock = {
            cidr   = "0.0.0.0/0"
            except = concat(var.internet_egress_denied_cidrs, var.internet_egress_extra_denied_cidrs)
          }
        }]
      }])
    }
  }
  depends_on = [kubernetes_namespace_v1.minecraft, kubernetes_namespace_v1.containers]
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
