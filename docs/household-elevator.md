# 세대(동·호수)별 기기 · 동 공용 엘리베이터

[← README](../README.md)

## 무엇이 바뀌나

| 항목 | 전 | 후 |
|---|---|---|
| 기기 주인 | 사용자 한 명 | 세대(동 + 호수). 같은 동·호수로 가입한 가족은 같은 기기를 보고 제어 |
| 회원가입 | 이름 · 이메일 · 비밀번호 | + 동 · 호수 |
| 엘리베이터 | 기기 종류 중 하나로 등록 | 동마다 한 대인 공용 기기. 기기 등록 종류에는 없고, 기기 현황 화면의 별도 **공용 엘리베이터** 카드에서 **사용 / 미사용**만 정함 |
| 엘리베이터 호출 | 층 입력, 진행 중이면 거절 | 우리 세대 층으로 호출(1203호 → 12층). 같은 동 다른 세대 호출은 대기열에서 차례대로 처리, 같은 층 중복만 거절 |
| 시뮬레이터 | 기기 카드 나열 | 동 → 공용 엘리베이터 → 호수별로 묶어 표시, 세대 선택 목록, 엘리베이터 대기열 표시 |
| 기기 ID | `light-5-01` | `light-101-1203-01`, 공용 엘리베이터 `elevator-101` |
| MQTT homeId | 사용자 번호 `home/5/...` | 세대 `home/101-1203/...`, 공용 엘리베이터 `home/101-common/...` |

## API

| 메서드 · 주소 | 서비스 | 설명 |
|---|---|---|
| `POST /api/v1/auth/signup` | auth | 본문에 `dong`, `ho` 추가 (필수) |
| `GET /api/v1/devices/household` | device | 내 세대 `{ dong, ho, floor, useElevator, elevatorDeviceId }`, 없으면 `data: null` |
| `PUT /api/v1/devices/household` | device | 동·호수 등록/변경 `{ dong, ho }` (세대 구조 이전에 가입한 계정용) |
| `PUT /api/v1/devices/household/elevator` | device | 공용 엘리베이터 사용 / 미사용 `{ use: true \| false }` |
| `GET /api/v1/devices` | device | 우리 세대 기기 + (사용 중이면) 같은 동 공용 엘리베이터. 세대가 없으면 409 `HOUSEHOLD_REQUIRED` |
| `POST /api/v1/devices` | device | `type: elevator` 는 400 (공용이라 등록하지 않음) |
| `DELETE /api/v1/devices/elevator-101` | device | 400 (공용 엘리베이터는 삭제하지 않고 미사용으로 바꿈) |
| `POST /api/v1/elevator/calls` | control | `floor` 생략 시 우리 세대 층. 응답에 `waitingAhead`(앞에서 기다리는 호출 수). 미사용 세대는 403 |

household 주소는 기존 Gateway 라우트(`/api/v1/devices` 접두사, JWT 검사 대상)를 그대로 쓰려고 `/devices` 아래에 두었습니다. Gateway · HTTPRoute 변경은 없습니다.

## DB

- 새 테이블 `households (dong, ho, use_elevator)`, `users.household_id`
- `devices` 에 `household_id`, `dong`, `home_id` 추가. 공용 엘리베이터는 `household_id`, `user_id` 가 비어 있음
- 이미 있는 스키마는 `db/migrations/20261207_household.sql` 을 한 번 실행합니다. **기존 기기는 모두 지워집니다** (세대 정보가 없어 새 구조에서 쓸 수 없음. 팀 결정: 삭제 후 새로 등록). 사용자 계정은 남고, 로그인하면 동·호수 입력 화면이 먼저 나옵니다.

```bash
psql -h <DB 서버> -U <사용자> -d homeiot -v schema=dev -f db/migrations/20261207_household.sql
```

## 배포 순서

1. dev 스키마에 마이그레이션 실행 (위 명령)
2. PR 병합 → 서비스 이미지 빌드 · 배포 (auth, device, control, telemetry, simulator, web 모두 바뀜)
3. 사용자 화면에서 로그인 → 동·호수 입력 → 기기 다시 등록, 기기 현황 화면의 공용 엘리베이터 카드에서 "사용"
4. prod 는 dev 에서 확인한 뒤 같은 순서로

마이그레이션 전 코드가 먼저 배포되면 새 컬럼이 없어 device · telemetry 가 오류를 냅니다. 반드시 1 → 2 순서로 합니다.
