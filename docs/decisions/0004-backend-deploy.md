# 0004. Backend 중앙 배포

> Status: APPROVED
> Owner: Infrastructure
> Last reviewed: 2026-12-21
> Canonical source: GitHub
> Origin: GitHub Issue #44

- ADR Status: ACCEPTED
- Decision date: 2026-12-21
- Related Issue: #44, haeinChoe/guardbench-backend#60
- Extends: [ADR 0002](0002-component-deploy-model.md)

## Context

[ADR 0002](0002-component-deploy-model.md)는 이 저장소가 환경과 배포를 소유하고, 컴포넌트 저장소는 코드와 배포 신호만 소유하도록 정했다. Backend는 별도 결정으로 남겨 두었다.

지금 Backend 배포에는 다음 문제가 있다.

- 배포 role은 Backend 저장소를 신뢰하지만 그 저장소에 배포 workflow가 없다.
- ECS 서비스는 `task_definition` 변경을 무시한다. 그래서 Terraform에서 환경변수를 고쳐도 떠 있는 앱에는 반영되지 않는다.
- Worker에는 헬스체크가 없다. 큐를 읽지 못해도 프로세스만 살아 있으면 배포가 성공으로 끝난다.
- Flyway가 앱 시작 때 실행되므로, DB 구조가 바뀐 버전은 이미지만 되돌려서는 롤백되지 않을 수 있다.

환경은 dev 하나이고, 아직 실제 사용자와 보존할 데이터가 없다.

## Decision

### 1. 흐름

```
Backend     PR → CI 검증 → 리뷰 → dev 병합 → workflow_dispatch API(ref dev, sha)

이 저장소   dev 브랜치의 Backend 배포 workflow (GitHub Environment dev, OIDC)
              1. sha가 Backend dev 이력에 있는지 검증
              2. ECR에 sha 이미지가 있으면 재사용, 없으면 빌드해 저장
              3. SSM Parameter에서 배포 대상 값 읽기
              4. DB 마이그레이션 버전 비교
              5. API와 Worker의 task definition 조립, 검사, 등록
              6. Worker 배포 → 확인 → API 배포 → 확인
              7. GitHub Deployment 기록
```

- API와 Worker는 항상 같은 sha로 배포한다.
- 롤백은 이전 sha를 입력해 같은 workflow를 실행한다.
- 같은 환경에는 배포를 하나씩만 실행하고, `dev`가 아닌 ref는 거부한다.
- 이미지는 sha당 한 번만 만든다. 성능 실험도 같은 이미지를 쓴다.
- AWS 권한은 이 저장소에만 둔다. Backend 저장소를 신뢰하는 배포 role과 정책은 제거한다.

### 2. task definition은 배포 workflow가 조립한다

실행 설정은 세 가지를 합쳐 매번 새로 만든다. 떠 있는 revision을 복사하지 않는다.

| 재료 | 내용 |
| --- | --- |
| `deploy/backend/dev.json` | CPU, 메모리, API 개수, 동시성 같은 환경 설정 |
| SSM Parameter | Terraform이 기록한 DB 주소, 큐 URL, role ARN 같은 자원 값 |
| 입력 sha | 이미지 |

- 환경변수 이름과 값의 출처는 연결 파일 하나에 적는다. dev 조립 코드와 성능 실험 Terraform이 같은 파일을 읽는다. 값은 환경마다 따로 둔다.
- 성능 실험의 task definition은 지금처럼 Terraform이 소유한다.
- `WORKER_ENABLED`는 역할로 정한다. API는 `false`, Worker는 `true`이며 설정 파일에서 바꿀 수 없다.
- 필요한 값이 하나라도 비어 있으면 아무것도 등록하지 않고 멈춘다.
- Terraform은 서비스를 만들 때 필요한 최소 task definition만 둔다. dev의 `app_image_tag`와 앱 실행 설정은 Terraform에서 제거한다.
- 비밀번호는 지금처럼 Secrets Manager 참조로만 넣는다.
- 판정 프롬프트는 Backend 저장소 파일로 관리한다(haeinChoe/guardbench-backend#60). Terraform의 프롬프트 변수는 제거한다.

### 3. DB 구조 변경

- 마이그레이션은 추가만 하고, 적용된 파일은 고치지 않는다.
- dev에서는 호환되지 않는 변경이나 그 이전으로의 롤백에 DB 초기화를 허용한다. 순서는 앱 중지 → DB와 큐 비우기 → 앱 시작이다. 큐 메시지의 `schemaVersion` 변경도 같은 방식으로 처리한다.
- **workflow는 초기화하지 않는다.** 배포할 sha의 마이그레이션 버전이 떠 있는 버전보다 낮으면 멈추고 알린다. 초기화는 사람이 결정한다.
- **끝나는 조건:** 보존할 데이터나 실제 사용자가 생기면 이 방식을 쓰지 않는다. 이전 버전과 호환되는 단계별 변경(추가 → 채우기 → 전환 → 삭제)으로 바꾸고 새 ADR로 기록한다.

### 4. 배포 판정

ECS rolling 배포(최소 100%, 최대 200%)와 circuit breaker 자동 복구를 유지한다.

| 대상 | 통과 조건 |
| --- | --- |
| API | ALB 헬스체크 `/health` |
| Worker | 시작한 뒤 세 큐를 각각 한 번 이상 읽음 |

- Worker 헬스체크는 한 번 통과하면 다시 실패로 바뀌지 않는다. SQS 장애 때 Worker가 계속 재시작되는 것을 막기 위해서다.
- 새 Worker가 통과하기 전에는 이전 Worker를 내리지 않는다.
- 시험 메시지나 TestRun은 만들지 않는다. 헬스체크는 앱이 큐를 읽는지만 본다.
- 자동 복구된 서비스도 ECS에는 안정 상태로 보인다. workflow는 떠 있는 revision이 이번에 등록한 것과 같은지 비교해 성공을 판정한다.
- 배포 뒤에 생긴 권한, 네트워크 장애는 배포 판정이 아니라 경보로 다룬다.

### 5. 순서와 되돌리기

Worker를 먼저 배포하고, 성공하면 API를 배포한다.

| 실패한 곳 | 결과 |
| --- | --- |
| Worker | ECS가 Worker를 복구한다. API는 배포하지 않는다 |
| API | ECS가 API를 복구한다. workflow가 Worker를 배포 전 revision으로 되돌린다 |

되돌리기에 성공해도 배포는 실패로 기록한다. Worker 헬스체크가 없는 버전으로는 롤백하지 않는다.

### 6. 첫 배포

- Terraform은 서비스를 0개로 만든다. 첫 배포가 이미지를 넣고 Worker 2개, API 1개로 올린다.
- Terraform은 이후 `desired_count`를 바꾸지 않는다(`ignore_changes`). Worker는 자동 확장이 2~4개 사이에서 조절한다.
- 자동 확장 대상의 최소 개수도 0으로 시작한다. 최소 개수를 2로 등록하면 AWS가 이미지가 없는 Worker를 바로 2개로 올리기 때문이다. Terraform은 이 값을 바꾸지 않고(`ignore_changes`), 배포가 Worker를 올린 직후 2로 맞춘다.
- 첫 배포가 실패하면 돌아갈 버전이 없으므로 서비스와 자동 확장 최소 개수를 0으로 내리고 실패로 기록한다.
- apply는 사람이 plan과 비용을 확인하고 승인한 뒤 실행한다. 순서는 `shared` → `dev`다. 첫 배포는 수동으로 시작하고, 이후에는 Backend `dev` 병합 때 자동으로 시작한다.

## Alternatives

1. **떠 있는 task definition을 복사해 이미지만 바꾼다.** 구현이 가장 짧다. 하지만 설정의 주인이 AWS에 떠 있는 값이 되어, 손으로 고친 값이 계속 이어지고 이력이 남지 않는다.
2. **Terraform이 dev 앱도 배포한다.** 설정이 한곳에 모인다. 하지만 앱만 바뀌어도 state 전체에 쓰기 권한이 필요하고, 앱 배포와 인프라 변경이 섞인다.
3. **blue/green으로 배포한다.** API 트래픽을 한 번에 바꿀 수 있다. 하지만 DB와 큐를 함께 쓰므로 이번에 풀려는 구조 변경 문제는 그대로 남는다.
4. **API와 Worker를 동시에 배포한다.** 빠르다. 하지만 새 API가 보낸 메시지를 아직 떠 있는 이전 Worker가 받을 수 있고, 한쪽만 실패하면 되돌리는 순서가 복잡해진다.
5. **배포 뒤 workflow가 로그로 Worker를 확인한다.** 앱을 고치지 않아도 된다. 하지만 이전 Worker가 이미 내려간 뒤에 실패를 알게 된다.
6. **배포마다 TestRun을 실행한다.** 전체 흐름을 확인할 수 있다. 하지만 고객 앱 호출과 판정 모델 비용이 생기고 외부 상태에 따라 배포가 실패한다.

## Consequences

**장점**
- 앱 실행 설정이 Git에 남고, 같은 sha와 설정이면 같은 결과가 나온다.
- 큐를 읽지 못하는 Worker는 이전 Worker를 대체하지 못한다.
- Frontend와 Backend가 같은 배포 모델을 쓴다.

**비용과 위험**
- 조립 코드와 연결 파일을 새로 관리해야 한다. CI에서 조립 결과를 시험한다.
- Worker와 API 배포 사이에 새 Worker와 이전 API가 함께 떠 있다. 메시지 형식이 같으면 문제가 없고, 형식이 바뀌면 3번의 초기화 방식을 쓴다.
- dev DB를 초기화하면 저장된 결과가 사라진다.
- 큐를 읽지만 처리에 실패하는 Worker는 헬스체크로 잡지 못한다. DLQ와 오류 로그 경보로 확인한다.

**되돌리기:** 새 ADR로 대체한다. 현재 동작하는 Backend 배포 경로가 없으므로 전환 중 잃는 동작은 없다.

**범위 밖:** 릴리스 배포, 성능 실험의 배포 방식, 적정 개수와 자원 크기(성능 측정에서 정한다), 판정 모델과 프롬프트의 최종 선택.

## Validation

- 조립 결과 시험: 환경변수 전체, 역할별 `WORKER_ENABLED`, 빈 값이면 등록 전에 실패.
- Floci 시험: 정상 배포, Worker 실패 시 API 미배포, API 실패 시 Worker 되돌리기, 첫 배포 실패 시 0개.
- 실제 이미지에서 Worker 헬스체크 명령이 실행되는지 확인한다.
- 과거 sha 이미지 하나를 실제로 빌드한다.
- 서비스 개수가 0인 상태에서 자동 확장이 첫 배포 전에 Worker를 띄우지 않는지 확인한다.
- AWS dev에서의 확인 범위와 비용 상한은 apply 전에 정한다.
