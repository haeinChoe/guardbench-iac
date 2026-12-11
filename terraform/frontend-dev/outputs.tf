# ============================================
# CloudFront / S3 Outputs
# ============================================
output "frontend_url" {
  description = "Frontend URL (CloudFront default domain)"
  value       = "https://${aws_cloudfront_distribution.frontend.domain_name}"
}

output "cloudfront_distribution_id" {
  description = "CloudFront distribution ID (for cache invalidation)"
  value       = aws_cloudfront_distribution.frontend.id
}

output "cloudfront_domain_name" {
  description = "CloudFront distribution domain name"
  value       = aws_cloudfront_distribution.frontend.domain_name
}

output "s3_frontend_bucket" {
  description = "S3 bucket name for frontend static files"
  value       = aws_s3_bucket.frontend.id
}

output "s3_frontend_bucket_arn" {
  description = "S3 frontend bucket ARN"
  value       = aws_s3_bucket.frontend.arn
}

# ============================================
# Frontend 배포 Role Outputs
# ============================================
output "frontend_deploy_role_arn" {
  description = "Role ARN used by the frontend deploy workflow via OIDC"
  value       = aws_iam_role.frontend_deploy.arn
}

output "frontend_deploy_role_name" {
  description = "Role name used by the frontend deploy workflow via OIDC"
  value       = aws_iam_role.frontend_deploy.name
}
