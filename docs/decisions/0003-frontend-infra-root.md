# 0003. Frontend 인프라를 독립 Terraform root로 분리

> Status: APPROVED
> Owner: Infrastructure
> Last reviewed: 2026-12-11
> Canonical source: GitHub
> Origin: GitHub Issue #36

- ADR Status: ACCEPTED
- Decision date: 2026-12-11
- Related Issue: #36; ADR 0001(root 표 갱신), ADR 0002(Frontend 배포 자원 위치 갱신); Frontend 저장소 haeinChoe/guardbench-frontend ADR 0005·0006

## Context

Frontend 배포 자원은 `terraform/dev`에 있다. 같은 root에 ALB, ECS, RDS, SageMaker endpoint, EC2도 있다.

- 제공 버킷, CloudFront, 보관 버킷, SSM이 모두 `terraform/dev`에 있다.
- CloudFront의 `/api/*` origin은 `aws_lb.main`을 직접 참조한다.
- Frontend 배포 role은 `terraform/shared`에 있다. 같은 root에 VPC, Interface VPC endpoint 16개, ECR, GitHub OIDC provider가 있다.

그래서 Frontend만 배포하려 해도 Backend 환경 전체와 VPC endpoint를 apply해야 한다.

Frontend에는 demo mode가 생겼다(Frontend ADR 0005·0006). Backend 없이도 Frontend의 API 로직 전체를 확인할 수 있다. 따라서 두 컴포넌트를 함께 배포할 이유가 없다.

새 계정에는 아직 apply한 적이 없다. 그래서 지금 자원 위치를 바꿔도 state를 옮기는 비용이 없다.

## Decision

### Root 구성

| root | 담는 것 | 의존 |
| --- | --- | --- |
| `terraform/github-oidc` (신규) | GitHub Actions OIDC provider | 없음 |
| `terraform/frontend-dev` (신규) | Frontend 제공 버킷, CloudFront와 OAC, SPA rewrite function, 보관 버킷, 배포 대상 SSM, Frontend 배포 role과 policy | `github-oidc` |
| `terraform/shared` | VPC, VPC endpoint, ECR, ECS cluster, Backend 공통 IAM | `github-oidc` (Backend 배포 role) |
| `terraform/dev` | dev API·Worker·RDS·SQS·ALB, dev용 SageMaker endpoint | `shared` |
| `terraform/performance-base`, `terraform/performance-experiment` | ADR 0001 그대로 | `shared`, `github-oidc` |

- `frontend-dev`는 VPC, ALB, `shared`·`dev`의 state를 읽지 않는다.
- OIDC provider는 계정당 하나다. 비용이 없는 이 자원만 따로 둔다. 각 컴포넌트의 role은 그 컴포넌트의 root가 가진다.
- 다른 root는 provider ARN을 `github-oidc`의 output에서 읽는다(`terraform_remote_state`).
- 기존 provider를 쓰는 계정이면 provider ARN을 변수로 받는다. 지금 `shared`가 하는 방식을 옮긴다.
- 릴리스 환경이 생기면 같은 구성으로 `terraform/frontend-release`를 둔다.

### `/api/*` 연결

- `frontend-dev`는 Backend origin 주소를 선택 변수로 받는다. 예: `api_origin_domain`, 기본값 없음.
- 값이 없으면 CloudFront에 `/api/*` origin과 behavior를 만들지 않는다.
- 값을 넣고 다시 apply하면 `/api/*`를 그 origin으로 보낸다.
- 브라우저는 계속 같은 origin의 `/api/v1`로 요청한다. CORS 설정은 필요 없다.
- Backend root의 output을 자동으로 읽어 연결할지는 Backend 배포 개편에서 정한다. 지금 자동으로 연결하면 두 컴포넌트가 다시 묶인다.

### dev 기본 모드

- Backend가 연결되기 전까지 `deploy/frontend/dev.config.json`은 기본 `demo`, 허용 `api`·`demo`로 둔다.
- Backend를 연결할 때 기본을 `api`로 바꾼다.

### 바뀌지 않는 것

- ADR 0002의 배포 흐름, 두 버킷, 업로드와 롤백, smoke check, SSM 경로(`/guardbench/dev/frontend/*`), 배포 기록은 그대로다.
- 배포 role의 신뢰 조건(변경할 수 없는 OIDC sub, `dev` 브랜치 workflow만 신뢰)과 권한 범위도 그대로다. 정의하는 root만 바뀐다.
- 자원 이름이 바뀌지 않으므로 iac Environment 변수 `FRONTEND_DEPLOY_ROLE_ARN`도 바뀌지 않는다.

### Apply 순서

1. `github-oidc`
2. `frontend-dev`

Frontend 배포에는 이 둘만 필요하다. `shared`, `dev`, 성능 root는 각자의 필요에 따라 따로 apply한다.

## Alternatives

1. **`dev`에 그대로 두고 `-target`으로 일부만 apply**: 계속 쓸 수 있는 방법이 아니다. 다음 전체 apply에서 의존 자원이 같이 생긴다.
2. **OIDC provider를 `shared`에 두고 `frontend-dev`가 data source로 조회**: provider를 만드는 apply가 여전히 `shared`에 묶인다.
3. **`/api/*`를 Backend state에서 자동으로 연결**: Frontend apply가 Backend state의 존재에 의존하게 된다.
4. **Backend에 별도 도메인을 두고 `apiBaseUrl`을 절대 주소로 설정**: CORS와 인증서 관리가 추가된다. 같은 origin으로 충분하다.

## Consequences

- Frontend는 Backend 없이 apply하고 배포할 수 있다. 비용은 S3, CloudFront, SSM 수준이다.
- root가 두 개 늘어난다. 문서에 apply 순서를 적는다.
- `shared`와 `performance-base`의 provider 참조가 `github-oidc` output으로 바뀐다.
- Backend가 생기기 전 dev 사이트는 demo가 기본이다. API mode를 고르면 `/api/*` behavior가 없으므로 API 오류가 표시된다. 이는 의도한 동작이다.
- `terraform/dev`의 Frontend 관련 output, 변수, CloudFront 접근을 위한 ALB 규칙은 정리 대상이다. ALB 규칙 정리는 Backend 배포 개편에서 한다.

## Validation

- 각 root에서 `terraform init -backend=false`와 `terraform validate`를 실행한다.
- `frontend-dev`에서 `api_origin_domain`이 있을 때와 없을 때 모두 plan 형태가 맞는지 확인한다(fmt/validate, 가능하면 Floci).
- 기존 스크립트 단위 테스트와 Floci 파이프라인 테스트가 통과해야 한다.
- 실제 apply는 별도 승인 후에 하고, plan·비용을 먼저 보고한다.

## 변경 이력

- 2026-12-11 (#36): 최초 작성.
