# 0002. 컴포넌트 단위 중앙 배포 모델과 Frontend 배포

> Status: APPROVED
> Owner: Infrastructure
> Last reviewed: 2026-12-11
> Canonical source: GitHub
> Origin: GitHub Issue #22, #30

- ADR Status: ACCEPTED
- Decision date: 2026-12-10
- Related Issue: #22, #30; Frontend 저장소 haeinChoe/guardbench-frontend (ADR 0002, `docs/operations/frontend-deployment.md` 갱신 대상)

## Context

Frontend 배포는 Frontend 저장소의 `deploy.yml`이 `main` push 때 S3 sync와 CloudFront invalidation을 직접 실행하는 구조다.
새 AWS 계정과 fork 기준으로는 이 경로가 동작하지 않는다.

- 배포 대상이 workflow에 고정돼 있다. bucket 이름, 이전 계정의 distribution ID, region이 모두 workflow 안에 있다.
- 이 저장소의 Frontend 배포 role은 이전 조직 저장소의 `main` 브랜치만 신뢰한다.
- Frontend의 데이터 모드와 API 주소(`VITE_DATA_MODE`, `VITE_API_BASE_URL`)는 빌드 시점 값이다. 환경 설정을 바꾸려면 다시 빌드해야 한다.
- 배포 로직이 컴포넌트 저장소마다 흩어져 있어서, 이 저장소의 자원이 바뀌면 다른 저장소의 workflow도 함께 고쳐야 한다.

저장소 규칙상 `dev` 변경은 PR 리뷰 후에만 반영되고, `main`은 릴리스 때만 바뀐다.
환경은 dev 하나뿐이며, AWS 계정 변경은 이 결정의 고려 대상이 아니다.

## Decision

### 책임 경계

이 저장소가 **환경**을 소유한다. 환경은 인프라 자원, 배포 상태, 실행 설정, 배포 권한을 말한다.
컴포넌트 저장소(Frontend, 이후 Backend)는 코드, 검증, 배포 신호만 소유하며 AWS 권한을 갖지 않는다.

배포는 컴포넌트 단위로 한다. Frontend만 바뀌면 Frontend만 배포한다.

**불변식:** dev 환경에는 PR 리뷰를 거쳐 `dev`에 병합된 커밋만 배포된다.

이번 범위는 Frontend다. Backend는 이후 같은 틀을 따르며 별도 결정으로 다룬다.

### 흐름

```
Frontend  PR → CI 검증 → 리뷰 → dev 병합 → workflow_dispatch API(ref dev, sha)

이 저장소  dev 브랜치의 Frontend 배포 workflow (GitHub Environment dev, OIDC)
            1. sha가 Frontend dev 이력에 있는지 검증
            2. 보관 버킷에 sha의 빌드가 있으면 재사용, 없으면 빌드해 보관
            3. SSM Parameter에서 배포 대상 값 읽기
            4. 업로드: 해시 자산 → 확인 → 진입 파일 교체
            5. smoke check (실패하면 이전 버전으로 복구)
            6. 오래된 자산 정리
            7. GitHub Deployment 기록
```

- Frontend CI는 검증만 한다. lint, test, component test, 타입 검사다. 배포용 산출물은 만들지 않는다.
- `dev` 병합 후 Frontend는 이 저장소의 배포 workflow를 `workflow_dispatch` API로 실행한다. `ref`는 `dev`, 입력은 sha다. 인증은 이 저장소의 Actions: write 권한만 가진 토큰이다.
- 수동 배포와 롤백도 같은 트리거에 sha를 입력해 실행한다. 같은 검증을 거친다.
- 같은 환경에는 배포를 하나씩만 실행한다. 대기 중인 배포는 더 새로운 요청으로 대체된다.

### 빌드와 두 버킷

배포용 빌드는 이 workflow가 **sha당 한 번** 만든다. 같은 커밋, lockfile(`npm ci`), Frontend 저장소가 고정한 Node 버전으로 빌드한다.
빌드 결과는 보관 버킷에 저장하고, 이후 배포와 롤백은 저장된 빌드를 다시 쓴다. 보관본이 만료된 sha만 다시 빌드한다.

| | 보관 버킷 | 제공 버킷 |
| --- | --- | --- |
| 내용 | sha별 완결된 빌드: `frontend/<sha>/dist/`, `frontend/<sha>/build.json` | 현재 진입 파일, 현재와 최근 버전의 해시 자산, `config.json`, `version.json` |
| 환경 정보 | 없음 | 있음 |
| 변경 | 한 번 쓰면 바꾸지 않음 | 배포마다 바뀜 |
| 접근 | 비공개. 배포 role만 | CloudFront(OAC)로 공개 |
| 정리 | 수명 주기 규칙 | 배포 workflow의 자산 정리 + versioning 이전 버전 단기 만료 |

`build.json`에는 sha, 빌드 결과 해시, 파일 목록, Node 버전, 빌드 시각을 기록한다.
제공 버킷의 versioning은 사람의 실수에 대비한 안전망으로 유지하고, 이전 객체 버전은 짧게 만료한다.

### 실행 시점 설정

Frontend는 빌드 시점 변수 대신 제공 버킷의 `config.json`을 읽는다. 같은 빌드를 설정만 바꿔 배포할 수 있다.

| 키 | 값 |
| --- | --- |
| `dataMode` | 기본 모드. `api` 또는 `demo` |
| `allowedModes` | 허용 모드 목록. 비어 있지 않고 중복이 없으며 `dataMode`를 포함한다 |
| `apiBaseUrl` | API 기준 경로. `allowedModes`에 `api`가 있으면 비어 있으면 안 된다 |
| `environment` | 환경 이름 |

환경마다 기본 모드와 허용 모드를 이 저장소가 정한다. 사용자는 허용 모드 안에서 브라우저에서 모드를 고른다([Frontend ADR 0006](https://github.com/haeinChoe/guardbench-frontend/blob/dev/docs/decisions/0006-user-mode-selection.md)).

| 환경 | `dataMode` | `allowedModes` |
| --- | --- | --- |
| dev | `demo` | `api`, `demo` |
| 릴리스 | `api` | `api` |

dev의 기본 모드는 Backend를 연결하기 전까지 `demo`이고, 연결할 때 `api`로 바꾼다([ADR 0003](0003-frontend-infra-root.md)).

- 파일이 없거나 형식이 틀리면 오류로 처리한다. 기본값으로 대체하지 않는다.
- 비밀값을 넣지 않는다. 브라우저에 그대로 공개되는 파일이다.
- Frontend ADR 0002의 원칙(모드를 명시하고 조용히 다른 모드로 대체하지 않는다)은 그대로 유지된다. 모드를 정하는 근거만 빌드 시점 변수에서 실행 시점 설정으로 바뀐다.

### 업로드와 롤백

1. 새 빌드의 해시 자산을 먼저 올린다. 이 단계에서는 아무것도 지우지 않는다.
2. 업로드를 확인한 뒤 `index.html`, `config.json`, `version.json`을 마지막에 교체한다. 진입 파일은 캐시하지 않고(no-cache), 해시 자산은 영구 캐시한다(immutable).
3. smoke check가 실패하면 보관 버킷에서 이전 버전의 진입 파일을 가져와 즉시 되돌린다.
4. 자산 정리는 남겨 둘 버전들의 `build.json` 어디에도 없는 파일만 지운다.

자산을 바로 지우지 않는 이유는 두 가지다. 여러 버전이 같은 해시 자산을 공유할 수 있고, 배포 시점에 이미 열려 있는 브라우저는 이전 버전의 자산을 계속 요청한다.
업로드가 중간에 실패해도 진입 파일이 바뀌지 않았으므로 기존 사이트는 그대로 동작한다.

### smoke check

배포 직후 CloudFront 주소로 다음을 확인한다. `version.json`은 반영 지연을 고려해 재시도한다.

1. `/`가 200이고 진입 스크립트를 참조한다.
2. `version.json`의 sha와 빌드 해시가 배포한 값과 같다.
3. `config.json`의 값과 형식이 환경 설정과 같다.
4. `index.html`이 참조하는 자산이 모두 200이다.
5. 확장자 없는 경로가 `index.html`을 200으로 돌려준다.
6. Cache-Control이 진입 파일은 no-cache, 해시 자산은 immutable이다.

`/api/*`는 Backend 상태에 따라 결과가 달라지므로 Frontend 배포 판정에서 뺀다. 브라우저 렌더링 검사는 이번 범위에 넣지 않는다.

### 배포 대상 값

`terraform/frontend-dev`의 apply가 제공 버킷, 보관 버킷, CloudFront distribution ID를 SSM Parameter로 기록한다.
배포 workflow는 해당 경로의 값만 읽는다. workflow에 자원 식별자를 고정하지 않는다.

### 배포 기록

- dev 배포 이력은 이 저장소의 GitHub Deployments에 남긴다. 기본 토큰으로 기록한다.
- 지금 떠 있는 버전은 사이트의 `version.json`으로 확인한다.
- dev 배포 상태를 Git에 커밋하지 않는다. 봇 커밋은 PR 리뷰 원칙과 `dev` 보호 규칙에 어긋나고, 배포마다 이력이 쌓인다.
- 릴리스 조합(어떤 Frontend, Backend, IaC 버전이 함께 나가는지)의 기록 방식은 릴리스 작업에서 따로 정한다.

### 권한

- 배포 role은 이 저장소의 GitHub Environment `dev`와 `dev` 브랜치의 배포 workflow 파일만 신뢰한다. GitHub Environment `dev`의 deployment branch도 `dev`로 제한한다.
- 배포 role 권한은 제공 버킷과 보관 버킷의 객체 읽기·쓰기, 해당 distribution의 invalidation, 해당 SSM 경로 읽기로 제한한다.
- Frontend 저장소에는 AWS 자격 증명과 OIDC 신뢰 설정을 두지 않는다.
- 두 버킷, CloudFront, SSM Parameter, 배포 role과 policy는 `terraform/frontend-dev`에 둔다. GitHub OIDC provider는 `terraform/github-oidc`에 둔다([ADR 0003](0003-frontend-infra-root.md)).

### 제거하는 것

새 경로로 대체하며 호환 경로를 남기지 않는다.

- Frontend 저장소의 `main` push 배포 job과 그 AWS secret 의존
- 이 저장소의 이전 Frontend 배포 role(신뢰 정책)과 inline policy

### dev와 릴리스의 분리

- dev 환경은 각 저장소의 `dev`로 움직인다. 컴포넌트의 `dev` 커밋을 이 저장소 `dev` 브랜치의 workflow가 배포한다. workflow 변경도 이 저장소 `dev`에 병합되는 즉시 dev 배포에 반영된다.
- `main`은 릴리스 조합에만 쓴다. 릴리스 배포는 `main`의 릴리스 기록을 기준으로 같은 배포 로직을 실행하며, 별도 작업에서 정한다.
- 배포 workflow는 `dev`가 아닌 ref로 실행되면 거부한다.

## Alternatives

1. **저장소마다 직접 배포한다.**
   - 지금 구조이고 저장소 간 연결이 없다.
   - 하지만 저장소마다 AWS 권한과 자원 식별자가 생기고, 이 저장소의 자원과 어긋난다. 선택하지 않는다.
2. **dev는 저장소마다, 릴리스만 중앙에서 배포한다.**
   - dev 반영이 빠르다.
   - 하지만 배포 경로가 두 개가 되고, dev에서 검증한 배포 방식과 릴리스 배포 방식이 달라진다. 선택하지 않는다.
3. **dev 배포 상태를 Git manifest에 봇이 커밋하거나, 봇 PR을 자동 병합한다.**
   - 상태가 Git에 남는다.
   - 하지만 리뷰 없는 커밋이 `dev`에 들어가거나 리뷰가 형식이 된다. 선택하지 않는다.
4. **배포 대상 값을 `terraform output`, GitHub 변수, 자원 태그 조회로 전달한다.**
   - `terraform output`은 배포 workflow가 state를 읽어야 한다.
   - GitHub 변수는 apply 결과를 사람이 옮겨 적어야 한다.
   - 태그 조회는 조회 권한이 넓어지고 결과가 여러 개일 수 있다.
   - SSM Parameter는 apply가 직접 쓰고 workflow는 정해진 경로만 읽는다. SSM을 선택한다.
5. **Frontend CI가 빌드해 GHCR이나 S3에 산출물을 올린다.**
   - CI에서 검증한 산출물을 그대로 배포할 수 있다.
   - GHCR은 계정 밖 보관과 여러 환경 배포에 유리하지만, 계정 변경을 고려하지 않고 환경이 하나인 지금은 이점보다 관리할 것이 늘어난다.
   - Frontend CI가 S3에 직접 올리려면 Frontend 저장소에 다시 AWS 권한이 생긴다.
   - 배포 workflow가 sha당 한 번 빌드하고 보관하면 배포·롤백 대상이 하나로 고정된다. 이 방식을 선택한다.
6. **`sync --delete`로 덮어쓴다.**
   - 단순하다.
   - 하지만 업로드 중간 상태가 사용자에게 보이고, 열린 브라우저가 지워진 자산을 요청하며, 실패 시 되돌릴 원본이 없다. 선택하지 않는다.
7. **버전별 경로와 CloudFront KeyValueStore로 전환한다(blue/green).**
   - 전환과 롤백이 진입 파일 복사 없이 값 하나로 끝난다.
   - CloudFront Function과 KeyValueStore를 새로 관리해야 한다. 이후 개선 과제로 남긴다.
8. **`repository_dispatch`로 배포 신호를 보낸다.**
   - 이벤트 이름만으로 보낼 수 있고 토큰 권한이 Contents: write다.
   - 하지만 항상 기본 브랜치(`main`)의 workflow로 실행된다. `main`은 릴리스 전용이므로 dev 환경 배포가 릴리스 버전의 workflow에 묶이고, workflow 변경이 릴리스 전까지 반영되지 않는다. 선택하지 않는다.
   - `workflow_dispatch`는 실행할 ref를 지정할 수 있고, 수동 배포·롤백과 같은 트리거·입력을 쓴다.

## Consequences

**장점**
- AWS 권한과 자원 식별자가 이 저장소 한 곳에만 있다.
- Frontend 변경은 Frontend만 배포하고, 같은 빌드를 롤백에도 그대로 쓴다.
- 업로드 실패나 smoke check 실패가 사용자에게 깨진 화면으로 드러나지 않는다.
- 같은 빌드를 설정만 바꿔 다른 환경에 배포할 수 있다.

**비용과 위험**
- 배포 workflow가 Node 빌드 환경을 갖는다. 빌드 방법은 Frontend `package.json`에 있으므로 로직은 중복되지 않는다.
- CI가 검증한 빌드와 배포한 빌드는 같은 소스에서 따로 만든 결과물이다. lockfile과 고정 Node 버전으로 차이를 줄이고, 배포된 빌드는 smoke check로 검증한다.
- 저장소 사이에 신호 단계가 하나 생기고, dispatch 토큰을 관리해야 한다.
- 보관 버킷과 제공 버킷의 정리 규칙을 관리해야 한다.

**되돌리기:** 기존 Frontend 배포 경로는 이미 동작하지 않으므로, 새 경로로 전환하는 동안 잃는 동작은 없다. 이 결정을 되돌리려면 새 ADR로 대체한다.

**범위 밖:** Frontend OpenAPI 계약 검사 개선, Frontend demo 데이터 모드 구현, Backend 배포 개편, 릴리스 조합 기록, KeyValueStore 기반 전환.

## Validation

- `terraform/github-oidc`, `terraform/frontend-dev`의 `terraform fmt -check`와 `terraform validate`가 통과한다.
- 배포 role 신뢰 정책이 이 저장소의 `environment:dev`만 허용하고, 권한이 두 버킷, 해당 distribution, 해당 SSM 경로로 제한된다.
- 수동 실행으로 dev 배포 → smoke check 통과 → 이전 sha로 롤백이 한 번 통과한다.
- 업로드를 중간에 실패시켜도 기존 사이트가 그대로 응답한다.
- smoke check를 실패시키면 이전 버전으로 복구된다.
- 배포 workflow가 `dev` 외 ref에서 실행되면 배포 전에 실패한다.
- 실제 apply와 배포는 결정권자의 명시 승인 후에 한다.

## 변경 이력

- 2026-12-11 (#38): Frontend 배포 자원의 위치를 `terraform/frontend-dev`와 `terraform/github-oidc`로 바꾸고, dev의 기본 모드를 `demo`로 바꿨다. Frontend를 Backend 없이 apply하고 배포하기 위해서다([ADR 0003](0003-frontend-infra-root.md)). 배포 흐름, 자원 이름, SSM 경로, role의 신뢰 조건과 권한 범위는 그대로다.
- 2026-12-11 (#32): `config.json`에 `allowedModes`를 추가했다. 환경은 기본·허용 모드만 정하고, 허용 범위 안의 전환은 Frontend 사용자가 한다. 모드 전환마다 설정 PR과 배포가 필요하지 않게 하고, 릴리스 환경은 설정으로 demo를 막는다.
- 2026-12-10 (#30): 배포 트리거를 `repository_dispatch`에서 `workflow_dispatch`(ref `dev`)로 바꿨다. `repository_dispatch`는 기본 브랜치(`main`) workflow로만 실행되어 dev 환경 배포가 릴리스 버전에 묶였다. dev와 릴리스의 분리를 명시하고, 배포 role은 `dev` 브랜치 workflow만 신뢰한다.
