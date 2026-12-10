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

variable "github_oidc_provider_arn" {
  description = "Existing account-wide GitHub Actions OIDC provider ARN; null creates one"
  type        = string
  default     = null
  nullable    = true

  validation {
    condition = var.github_oidc_provider_arn == null || can(regex(
      "^arn:(aws|aws-us-gov|aws-cn):iam::[0-9]{12}:oidc-provider/token\\.actions\\.githubusercontent\\.com$",
      var.github_oidc_provider_arn,
    ))
    error_message = "github_oidc_provider_arn must be the token.actions.githubusercontent.com provider ARN."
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

# ============================================
# VPC / 네트워크 설정
# ============================================
variable "vpc_cidr" {
  description = "VPC CIDR block"
  type        = string
  default     = "10.1.0.0/16"
}

variable "availability_zones" {
  description = "Availability zones to use (2 AZ)"
  type        = list(string)
  default     = ["ap-northeast-2a", "ap-northeast-2c"]
}

variable "public_subnet_cidrs" {
  description = "CIDR blocks for public subnets (ALB)"
  type        = list(string)
  default     = ["10.1.1.0/24", "10.1.2.0/24"]
}

variable "private_subnet_cidrs" {
  description = "CIDR blocks for private subnets (ECS, RDS, VPC Endpoints)"
  type        = list(string)
  default     = ["10.1.10.0/24", "10.1.20.0/24"]
}
