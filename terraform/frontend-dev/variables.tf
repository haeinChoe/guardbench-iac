variable "project" {
  description = "Project name used for resource naming"
  type        = string
  default     = "guardbench"
}

variable "environment" {
  description = "Deployment environment (dev, staging, prod)"
  type        = string
  default     = "dev"
}

variable "aws_region" {
  description = "AWS region"
  type        = string
  default     = "ap-northeast-2"
}

variable "remote_state_bucket" {
  description = "S3 bucket storing Terraform remote state files"
  type        = string
  default     = "guardbench-terraform-state-apne2"
}

variable "remote_state_region" {
  description = "AWS region for the Terraform remote state bucket"
  type        = string
  default     = "ap-northeast-2"
}

variable "github_oidc_state_key" {
  description = "Remote state key for the GitHub OIDC provider root"
  type        = string
  default     = "github-oidc/terraform.tfstate"
}

# ============================================
# Frontend 제공 설정
# ============================================
variable "api_origin_domain" {
  description = "Backend origin domain name that receives /api/*; null creates no API origin or cache behavior"
  type        = string
  default     = null
  nullable    = true

  validation {
    condition     = var.api_origin_domain == null || can(regex("^[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)+$", var.api_origin_domain))
    error_message = "api_origin_domain must be a domain name without a scheme, port, or path."
  }
}

variable "spa_index_document" {
  description = "Index document for S3 static hosting"
  type        = string
  default     = "index.html"
}

variable "frontend_artifact_retention_days" {
  description = "Days before stored frontend builds under frontend/ expire from the artifact bucket"
  type        = number
  default     = 90

  validation {
    condition     = var.frontend_artifact_retention_days >= 1 && var.frontend_artifact_retention_days == floor(var.frontend_artifact_retention_days)
    error_message = "frontend_artifact_retention_days must be a positive whole number."
  }
}

variable "frontend_noncurrent_version_retention_days" {
  description = "Days before noncurrent object versions expire from the frontend serving bucket"
  type        = number
  default     = 7

  validation {
    condition     = var.frontend_noncurrent_version_retention_days >= 1 && var.frontend_noncurrent_version_retention_days == floor(var.frontend_noncurrent_version_retention_days)
    error_message = "frontend_noncurrent_version_retention_days must be a positive whole number."
  }
}

# ============================================
# Frontend 배포 Role 신뢰 조건
# ============================================
variable "frontend_deploy_github_repository" {
  description = "GitHub repository (owner/name) allowed to assume the frontend deploy OIDC role"
  type        = string
  default     = "haeinChoe/guardbench-iac"

  validation {
    condition     = can(regex("^[A-Za-z0-9-]+/[A-Za-z0-9_.-]+$", var.frontend_deploy_github_repository))
    error_message = "frontend_deploy_github_repository must be in owner/name form without wildcards."
  }
}

variable "frontend_deploy_github_owner_id" {
  description = "Numeric GitHub ID of the owner of frontend_deploy_github_repository, used in the immutable OIDC sub claim"
  type        = string
  default     = "280029171"

  validation {
    condition     = can(regex("^[0-9]+$", var.frontend_deploy_github_owner_id))
    error_message = "frontend_deploy_github_owner_id must be a numeric GitHub owner ID."
  }
}

variable "frontend_deploy_github_repository_id" {
  description = "Numeric GitHub ID of frontend_deploy_github_repository, used in the OIDC sub and repository_id claims"
  type        = string
  default     = "1387017401"

  validation {
    condition     = can(regex("^[0-9]+$", var.frontend_deploy_github_repository_id))
    error_message = "frontend_deploy_github_repository_id must be a numeric GitHub repository ID."
  }
}

variable "frontend_deploy_workflow_path" {
  description = "Path of the frontend deploy workflow file; the OIDC job_workflow_ref claim must be <repository>/<path>@<ref>"
  type        = string
  default     = ".github/workflows/deploy-frontend.yml"

  validation {
    condition     = can(regex("^\\.github/workflows/[^/*?\\s]+\\.ya?ml$", var.frontend_deploy_workflow_path))
    error_message = "frontend_deploy_workflow_path must be a workflow file directly under .github/workflows/."
  }
}

variable "frontend_deploy_allowed_refs" {
  description = "Branch refs of the frontend deploy workflow allowed in the OIDC job_workflow_ref claim; the workflow is started with workflow_dispatch on the dev branch"
  type        = list(string)
  default     = ["refs/heads/dev"]

  validation {
    condition = length(var.frontend_deploy_allowed_refs) > 0 && alltrue([
      for ref in var.frontend_deploy_allowed_refs : can(regex("^refs/heads/[^*?\\s]+$", ref))
    ])
    error_message = "frontend_deploy_allowed_refs must be a non-empty list of branch refs such as refs/heads/dev."
  }
}
