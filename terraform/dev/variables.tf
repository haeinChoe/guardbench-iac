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

variable "shared_state_key" {
  description = "Remote state key for the shared infrastructure root"
  type        = string
  default     = "shared/terraform.tfstate"
}

variable "github_oidc_state_key" {
  description = "Remote state key for the GitHub OIDC provider root"
  type        = string
  default     = "github-oidc/terraform.tfstate"
}

# ============================================
# Dev Backend ECS 설정
# ============================================
variable "api_container_port" {
  description = "Port exposed by the API container"
  type        = number
  default     = 8080
}

variable "dev_worker_min_capacity" {
  description = "Worker task count the deploy sets as the auto scaling minimum (also the start count); Terraform registers the target with 0"
  type        = number
  default     = 2

  validation {
    condition     = var.dev_worker_min_capacity >= 1 && var.dev_worker_min_capacity == floor(var.dev_worker_min_capacity)
    error_message = "dev_worker_min_capacity must be a positive whole number."
  }
}

variable "dev_worker_max_capacity" {
  description = "Maximum development Worker ECS task count"
  type        = number
  default     = 4

  validation {
    condition     = var.dev_worker_max_capacity >= 1 && var.dev_worker_max_capacity == floor(var.dev_worker_max_capacity) && var.dev_worker_max_capacity <= 4
    error_message = "dev_worker_max_capacity must be a whole number from 1 through 4."
  }
}

check "dev_worker_capacity_contract" {
  assert {
    condition     = var.dev_worker_min_capacity <= var.dev_worker_max_capacity
    error_message = "dev_worker_min_capacity must be less than or equal to dev_worker_max_capacity."
  }
}

# ============================================
# Dev RDS / Access Host 설정
# ============================================
variable "db_port" {
  description = "RDS PostgreSQL port"
  type        = number
  default     = 5432
}

variable "dev_db_instance_class" {
  description = "Instance class for the development RDS"
  type        = string
  default     = "db.t4g.micro"
}

variable "dev_db_allocated_storage" {
  description = "Allocated storage in GiB for the development RDS"
  type        = number
  default     = 20
}

variable "dev_db_max_allocated_storage" {
  description = "Maximum autoscaled storage in GiB for the development RDS"
  type        = number
  default     = 100
}

variable "dev_db_backup_retention_period" {
  description = "Backup retention period in days for the development RDS"
  type        = number
  default     = 1
}

variable "db_access_host_enabled" {
  description = "Create the private SSM-managed host used for RDS port forwarding"
  type        = bool
  default     = true
}

variable "db_access_host_instance_type" {
  description = "EC2 instance type for the private RDS access host"
  type        = string
  default     = "t3.micro"
}

# ============================================
# SageMaker / Observability 설정
# ============================================
variable "sagemaker_classifier_endpoint_enabled" {
  description = "Create the billable ml.g5.xlarge SageMaker real-time endpoint; model, endpoint configuration, IAM, and PrivateLink remain managed when false"
  type        = bool
  default     = false
}

variable "alarm_email" {
  description = "Optional email address that confirms the dev SNS topic subscription"
  type        = string
  default     = null
  nullable    = true
}

# ============================================
# Backend 배포 Role 신뢰 조건
# ============================================
variable "backend_deploy_github_repository" {
  description = "GitHub repository (owner/name) allowed to assume the backend deploy OIDC role"
  type        = string
  default     = "haeinChoe/guardbench-iac"

  validation {
    condition     = can(regex("^[A-Za-z0-9-]+/[A-Za-z0-9_.-]+$", var.backend_deploy_github_repository))
    error_message = "backend_deploy_github_repository must be in owner/name form without wildcards."
  }
}

variable "backend_deploy_github_owner_id" {
  description = "Numeric GitHub ID of the owner of backend_deploy_github_repository, used in the immutable OIDC sub claim"
  type        = string
  default     = "280029171"

  validation {
    condition     = can(regex("^[0-9]+$", var.backend_deploy_github_owner_id))
    error_message = "backend_deploy_github_owner_id must be a numeric GitHub owner ID."
  }
}

variable "backend_deploy_github_repository_id" {
  description = "Numeric GitHub ID of backend_deploy_github_repository, used in the OIDC sub and repository_id claims"
  type        = string
  default     = "1387017401"

  validation {
    condition     = can(regex("^[0-9]+$", var.backend_deploy_github_repository_id))
    error_message = "backend_deploy_github_repository_id must be a numeric GitHub repository ID."
  }
}

variable "backend_deploy_workflow_path" {
  description = "Path of the backend deploy workflow file; the OIDC job_workflow_ref claim must be <repository>/<path>@<ref>"
  type        = string
  default     = ".github/workflows/deploy-backend.yml"

  validation {
    condition     = can(regex("^\\.github/workflows/[^/*?\\s]+\\.ya?ml$", var.backend_deploy_workflow_path))
    error_message = "backend_deploy_workflow_path must be a workflow file directly under .github/workflows/."
  }
}

variable "backend_deploy_allowed_refs" {
  description = "Branch refs of the backend deploy workflow allowed in the OIDC job_workflow_ref claim; the workflow is started with workflow_dispatch on the dev branch"
  type        = list(string)
  default     = ["refs/heads/dev"]

  validation {
    condition = length(var.backend_deploy_allowed_refs) > 0 && alltrue([
      for ref in var.backend_deploy_allowed_refs : can(regex("^refs/heads/[^*?\\s]+$", ref))
    ])
    error_message = "backend_deploy_allowed_refs must be a non-empty list of branch refs such as refs/heads/dev."
  }
}
