# Backend 배포 실행 안내

> Status: DRAFT
> Owner: Infrastructure
> Origin: GitHub Issue #52, #58
> 근거: [ADR 0004](decisions/0004-backend-deploy.md)

[`Deploy Backend`](../.github/workflows/deploy-backend.yml) workflow가 Backend commit 하나를 dev에 배포합니다. [`Build Backend Image`](../.github/workflows/build-backend-image.yml)로 이미지를 확인하거나 만든 뒤, 그 이미지로 Worker → API 순서로 배포합니다.

## 준비

1. `terraform/github-oidc` → `terraform/shared` → `terraform/dev` 순서로 apply합니다. 절차는 [Terraform runbook](../terraform/README.md)을 따릅니다.
2. 이 저장소에 GitHub environment `dev`를 만들어 deployment branch를 `dev`로 제한하고, 다음 변수를 설정합니다.

| 이름 | 값 |
| --- | --- |
| `AWS_REGION` | 자원을 만든 region |
| `BACKEND_IMAGE_ROLE_ARN` | `terraform/shared`의 output `backend_image_role_arn` (이미지 확인·업로드) |
| `BACKEND_DEPLOY_ROLE_ARN` | `terraform/dev`의 output `backend_deploy_role_arn` (SSM 읽기, task definition 등록, 서비스 변경) |

role이 둘이라 workflow도 job 두 개(`image`, `deploy`)로 나뉩니다.

## 배포 실행

입력은 `sha` 하나입니다. 이 저장소의 `dev` 브랜치에서만 실행합니다.

```bash
gh workflow run deploy-backend.yml -R haeinChoe/guardbench-iac --ref dev -f sha=<Backend commit SHA 40자>
```

`sha`는 Backend `dev` 이력에 있고, Worker 헬스체크가 처음 들어간 `8b6b53c` 이후(또는 같은) commit이어야 합니다.

| 순서 | 내용 | 실패하면 |
| --- | --- | --- |
| 1 | 이미지: ref와 이력을 확인하고, ECR에 `sha` 태그가 없을 때만 빌드·푸시 | 배포 job이 시작하지 않습니다 |
| 2 | GitHub Deployment 기록 시작 | 배포하지 않습니다 |
| 3 | task definition 두 개 조립 | 아무것도 등록하거나 바꾸지 않습니다 |
| 4 | 배포 확인 (아래) | 아무것도 등록하거나 바꾸지 않습니다 |
| 5 | task definition 등록 → Worker 배포 → Worker 자동 확장 최소 개수 설정 → API 배포 | 6번으로 갑니다 |
| 6 | 5번이 실패하거나 취소되면 되돌리기 | - |
| 7 | 기록 마감과 Step Summary | - |

**4번 확인** (`scripts/backend-deploy/check-target.ts`, 읽기만 합니다)

- 조립한 두 이미지가 1번이 돌려준 이미지와 같은지 봅니다.
- `sha`에 Worker 헬스체크가 있는지 GitHub compare로 봅니다.
- 떠 있는 서비스의 이미지 태그(sha)와 대상 `sha`의 마이그레이션 최대 번호(`V<숫자>__*.sql`)를 비교합니다. 대상이 낮으면 멈춥니다. 두 서비스가 모두 0개(첫 배포, 또는 DB 초기화를 위해 내린 상태)면 비교하지 않습니다.

GitHub Deployment는 5번이 성공했을 때만 `success`이고, 되돌리기에 성공해도 `failure`입니다.

배포는 하나씩만 실행하고 실행 중인 배포는 취소하지 않습니다. 대기 중인 실행은 하나만 남습니다. 새 실행이 들어오면 이전 대기 실행은 취소되고 새 실행이 그 자리를 대체합니다.

## 롤백

이전 `sha`로 같은 workflow를 실행합니다. 되돌릴 버전도 4번 확인을 거치므로, 헬스체크가 없는 버전이나 마이그레이션 번호가 낮은 버전으로는 가지 못합니다.

## DB 초기화가 필요할 때

다음 두 경우에 필요합니다.

- 더 낮은 마이그레이션 버전으로 돌아갈 때. 4번에서 멈춥니다.
- DB 구조나 큐 메시지 형식이 이전 버전과 호환되지 않게 바뀔 때. **workflow는 이 경우를 알아내지 못하므로** Backend PR 리뷰에서 판단합니다.

workflow는 DB를 초기화하지 않습니다. 사람이 결정하고 실행하며, 보존할 데이터가 없는 dev에서만 씁니다([ADR 0004](decisions/0004-backend-deploy.md)).

**실제 AWS에서 확인하지 않은 절차입니다.**

1. 두 서비스를 0개로 내립니다. 관리자 권한으로 실행합니다. 배포 role로는 `--task-definition` 없는 `UpdateService`가 거부됩니다.

   ```bash
   aws ecs update-service --cluster <cluster> --service <service> --desired-count 0
   ```

2. 자동 확장이 Worker를 다시 올리지 않는지 확인합니다. [`dev-worker-autoscaling.tf`](../terraform/dev/dev-worker-autoscaling.tf)의 확장 경보는 큐 `gb-workitems`의 보이는 메시지가 64개 이상이거나 가장 오래된 메시지가 20초 이상이면 Worker를 하나 늘립니다. 두 서비스를 0개로 내려도 자동 확장 최소 개수는 배포가 정한 2로 남습니다. 2026-12-21 AWS 확인에서는 큐가 비어 있을 때 Worker가 약 7분 동안 0개로 남았습니다. 다만 그동안 자동 확장 대상을 바꾸면(예: 최대 개수를 바꾸는 terraform apply) 최소 개수 2로 다시 올라옵니다.
3. DB와 큐를 비웁니다.
4. 원하는 `sha`로 workflow를 실행합니다. 서비스가 모두 0개라 마이그레이션 비교를 건너뛰고, 첫 배포처럼 Worker는 시작 개수, API는 설정한 개수로 올라옵니다. 배포는 Worker를 올린 직후 자동 확장 최소 개수도 다시 맞춥니다.

## 실행 설정

배포할 때마다 API와 Worker의 task definition을 새로 조립합니다. 조립 코드는 [`scripts/backend-deploy/task-definitions.ts`](../scripts/backend-deploy/task-definitions.ts)입니다.

| 바꿀 것 | 고칠 곳 |
| --- | --- |
| CPU, 메모리, API 개수, Worker 동시성 | [`deploy/backend/dev.json`](../deploy/backend/dev.json) |
| 환경변수 이름, 값의 출처 | [`deploy/backend/environment.json`](../deploy/backend/environment.json) (성능 실험도 같은 파일을 읽습니다) |
| DB 주소, 큐 URL, role ARN, 로그 그룹 | `terraform/dev/backend-deploy.tf`의 SSM Parameter |
| Worker 시작 개수, 자동 확장 최소 개수 | Terraform 변수 `dev_worker_min_capacity` (SSM `worker-min-capacity`). 다음 배포 때 적용됩니다 |
| 이미지 | 입력 sha |

- `WORKER_ENABLED`는 역할로 정해집니다(API `false`, Worker `true`). 다르면 멈춥니다.
- 값이 하나라도 빠지거나 비어 있으면 빠진 이름을 모두 알리고 결과 파일을 만들지 않습니다.
- Worker 헬스체크와 `THC_*` 변수는 조립 코드가 넣습니다.

## 실패하면

Step Summary에 `sha`, 배포 결과와 이유, 서비스별 결과와 revision, 되돌리기 결과가 나옵니다. 실행하지 않은 단계는 `not run`입니다.

- 배포(`scripts/backend-deploy/deploy.ts deploy`)는 서비스당 15분까지 기다립니다. ECS가 이전 revision으로 복구한 서비스도 안정 상태로 보이므로, 이번에 등록한 revision인지 비교해 성공을 정합니다. 실패하면 멈춘 task의 이유를 최대 5개까지 로그와 결과 파일에 남깁니다.
- 배포는 Worker 서비스를 바꾼 직후, 기다리기 전에 자동 확장 최소 개수를 `worker-min-capacity`로 맞춥니다. 이미 실행 중인 Worker도 매번 맞춥니다. 이 요청이 실패하면 Worker 배포를 실패로 보고 API는 배포하지 않습니다.
- 되돌리기(`... restore`)는 배포가 바꾸기 시작한 서비스만 배포 전 revision과 개수로 되돌립니다. 첫 배포였다면 0개가 되고, Worker를 0개로 내린 뒤 자동 확장 최소 개수도 0으로 되돌립니다. 실행 중이던 Worker는 자동 확장이 정한 개수와 최소 개수를 유지합니다. 서비스당 10분까지 기다립니다.
- 되돌리기도 실패하면 Summary의 서비스별 결과를 보고 사람이 ECS 서비스를 확인합니다.

| 실패한 곳 | 배포가 남긴 상태 | 되돌리기가 하는 일 |
| --- | --- | --- |
| 서비스 확인, task definition 등록 | 서비스를 바꾸지 않음 | 없음 |
| Worker (최소 개수 설정 포함) | API를 배포하지 않음 | Worker를 되돌림. 첫 배포였다면 최소 개수도 0으로 |
| API | Worker는 새 revision | API, Worker 순서로 되돌림 |
| 실행 중 취소 | 시작한 서비스만 바뀜 | 시작한 서비스만 되돌림 |

## 검증

```bash
npm ci
npm run typecheck
npm test
npm run test:floci:backend   # Docker 필요. 기본 npm test에서는 실행하지 않습니다
```

Floci의 ECS는 서비스 배포와 되돌리기, 멈춘 task 조회까지만 흉내 냅니다. circuit breaker와 `rolloutState` `FAILED`, 컨테이너 헬스체크는 흉내 내지 않아서 Worker와 API 실패는 가짜 ECS 시험(`tests/backend-deploy/deploy.test.ts`)으로 확인합니다.

AWS IAM 권한, OIDC 신뢰 조건, 실제 ECR 업로드, workflow 전체 실행은 apply 뒤 첫 실행에서 확인합니다.
