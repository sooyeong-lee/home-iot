# 로컬 클러스터 반영 가이드 (sooyeong-lee/home-iot)

팀 저장소(team01-VisionUs) 최종 소스를 내 저장소 **sooyeong-lee/home-iot** 에 새로 올리고,
**로컬 클러스터(t1-loc)** 에 배포하는 순서입니다. 위에서부터 한 단계씩 그대로 따라 하면 됩니다.

전체 흐름: **PR 머지 → Jenkins가 이미지 빌드 · GHCR 올리기 → Jenkins가 배포 PR(태그 변경) 자동 머지 → Argo CD가 클러스터에 배포**

> 표기 약속
> - `PS>` 로 시작 = **윈도우 PC의 PowerShell** 에서 입력
> - `t1-base$` = 개발 VM(t1-base)에서 입력
> - `cp$` = 컨트롤 플레인(t1-loc-cp)에서 입력
> - `db$` = DB VM(t1-loc-db)에서 입력
> - `<...>` 는 내 값으로 바꿔 넣는 자리입니다 (꺾쇠 `< >` 도 지웁니다)

## 0. 로컬 환경 정보

| 역할 | VM | IP | 소스에 들어간 곳 |
|---|---|---|---|
| 개발(소스 수정) + Jenkins | t1-base | 10.10.31.20 (Jenkins 웹: `http://10.10.31.20:8090`) | `services/*/Jenkinsfile`, `web/Jenkinsfile` |
| DB (PostgreSQL) | t1-loc-db | 10.10.31.10 | `deploy/external/postgres-endpointslice.yaml` |
| 컨트롤 플레인 | t1-loc-cp | 10.10.31.11 | (kubectl 실행 위치) |
| 워커 노드 | t1-loc-w1 · w2 | - | 소스에 안 들어감 |
| Argo CD 웹 (MetalLB) | - | `https://10.10.31.100` (이미 설치됨) | - |
| Gateway 외부 IP (MetalLB) | - | `http://10.10.31.103` (사용자 화면, MetalLB가 배정) | `load/capacity*.js` 기본값 |
| Grafana / Prometheus (MetalLB) | - | 10.10.31.120 / 10.10.31.121 | `deploy/monitoring/monitoring-dev.yaml` |

- 저장소: `https://github.com/sooyeong-lee/home-iot.git` · 개발 폴더: `~/home-iot`
- 이미지: `ghcr.io/sooyeong-lee/home-iot/<서비스>` (auth · control · device · sample · simulator · telemetry · web · web-nginx)
- 로컬은 클러스터가 하나라 **dev overlay만** 씁니다 (prod 파일은 남겨 두지만 적용하지 않음)
- DB 스키마는 `dev` 하나를 씁니다

---

## 1. 윈도우 PC → t1-base 로 파일 옮기기

1. 받은 `home-iot-local.zip` 이 윈도우의 **다운로드** 폴더에 있다고 가정합니다.
2. 윈도우 시작 메뉴에서 **PowerShell** 을 열고 입력합니다.

```powershell
PS> scp "$env:USERPROFILE\Downloads\home-iot-local.zip" lab@10.10.31.20:~/
```

- 처음 접속이면 `Are you sure you want to continue connecting` → `yes` 입력
- 비밀번호는 VM 계정 `lab` 의 비밀번호 (입력해도 화면에 안 보이는 게 정상)

3. t1-base 에 접속합니다.

```powershell
PS> ssh lab@10.10.31.20
```

4. 압축을 풉니다.

```bash
t1-base$ sudo apt-get install -y unzip        # 이미 있으면 그냥 넘어감
t1-base$ rm -rf ~/home-iot-new && mkdir ~/home-iot-new
t1-base$ unzip -q ~/home-iot-local.zip -d ~/home-iot-new
t1-base$ ls ~/home-iot-new/home-iot           # README.md, deploy, services, web ... 가 보이면 OK
```

---

## 2. 기존 폴더 백업

지우기 전에 통째로 복사해 둡니다. (`.env` 같은 Git에 안 올라간 파일도 같이 보관됨)

```bash
t1-base$ cp -a ~/home-iot ~/home-iot-backup-$(date +%Y%m%d)
t1-base$ ls -d ~/home-iot-backup-*            # 백업 폴더가 보이면 OK
```

`~/home-iot` 가 아예 없다면 먼저 받아 옵니다.

```bash
t1-base$ cd ~ && git clone https://github.com/sooyeong-lee/home-iot.git
```

---

## 3. GitHub 토큰 만들기 (Jenkins · 이미지 받기 · Argo CD용)

1. 브라우저에서 GitHub 로그인 → 오른쪽 위 프로필 → **Settings**
2. 왼쪽 맨 아래 **Developer settings → Personal access tokens → Tokens (classic) → Generate new token (classic)**
3. Note: `home-iot-local`, Expiration: 원하는 기간
4. 체크: **repo**, **write:packages**, **read:packages**
5. **Generate token** → 나온 `ghp_...` 값을 메모장에 복사 (다시 볼 수 없음)

아래 단계의 `<토큰>` 자리에 이 값을 넣습니다. **토큰은 파일로 저장하거나 Git에 올리지 마세요.**

---

## 4. Jenkins 확인 (소스 올리기 전에)

Jenkins는 **main에 머지된 것을 2분마다 확인(pollSCM)** 해서, 바뀐 서비스만
테스트 → 이미지 빌드 → 취약점 스캔 → GHCR 올리기 → **배포 PR 생성 · 자동 머지** 까지 합니다.
그러면 Argo CD가 그 태그로 배포합니다. 새 소스의 Jenkinsfile은 이미 내 저장소 · 내 GHCR 로 바뀌어 있으니, Jenkins 쪽 설정만 맞는지 봅니다.

윈도우 브라우저에서 **http://10.10.31.20:8090** (Jenkins, t1-base 에 설치됨) 에 로그인해 확인합니다.

### 4-1. 자격 증명 1개 (Jenkins 관리 → Credentials → System → Global credentials)

| ID | 종류 | 값 |
|---|---|---|
| `github` | Username with password | Username: `sooyeong-lee`, Password: 3단계 토큰 |

- 이미 `github` 가 있으면: 토큰에 **write:packages** 권한이 있는지만 확인. 없으면 **Update** 로 새 토큰으로 바꿈

### 4-2. 작업(Job) 7개

이름과 Script Path가 아래처럼 되어 있어야 합니다. 각 작업 → **구성(Configure)** → **Pipeline** 부분에서 확인합니다.

| 작업 이름 | Repository URL | Branch | Script Path |
|---|---|---|---|
| auth | `https://github.com/sooyeong-lee/home-iot.git` | `*/main` | `services/auth/Jenkinsfile` |
| control | 〃 | 〃 | `services/control/Jenkinsfile` |
| device | 〃 | 〃 | `services/device/Jenkinsfile` |
| sample | 〃 | 〃 | `services/sample/Jenkinsfile` |
| simulator | 〃 | 〃 | `services/simulator/Jenkinsfile` |
| telemetry | 〃 | 〃 | `services/telemetry/Jenkinsfile` |
| web | 〃 | 〃 | `web/Jenkinsfile` (web · web-nginx 둘 다 빌드) |

- Repository의 Credentials 칸은 `github` 선택
- 없는 작업은 **새로운 Item → Pipeline** 으로 만들고 위 표대로 넣습니다 (Definition: *Pipeline script from SCM*, SCM: *Git*)

### 4-3. Jenkins 서버에 필요한 프로그램

Jenkins가 있는 t1-base 에서 확인합니다. 하나라도 `command not found` 면 설치해야 합니다.

```bash
t1-base$ sudo -u jenkins docker version && trivy --version && kustomize version && curl --version | head -1
```

- `sudo -u jenkins docker version` 이 permission denied 면: `sudo usermod -aG docker jenkins && sudo systemctl restart jenkins`
- Jenkins를 도커 컨테이너로 띄웠다면 이 확인은 건너뛰고, 첫 빌드의 Console Output 으로 확인합니다

---

## 5. 저장소 내용 교체 → PR → 머지 (t1-base)

새 브랜치에 올리고 GitHub에서 PR을 만들어 머지합니다. 머지되면 Jenkins 작업 7개가 이미지 8개(web 작업은 web · web-nginx 2개)를 모두 빌드합니다.

```bash
t1-base$ cd ~/home-iot
t1-base$ git checkout main
t1-base$ git pull                              # GitHub 최신 상태로 맞춤
t1-base$ git checkout -b chore/replace-final-source    # 작업 브랜치 만들기

# .git(기록 폴더)만 남기고 전부 삭제
t1-base$ find . -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} +
t1-base$ ls -a                                 # . .. .git 만 보이면 OK

# 새 소스 복사 (끝의 /. 까지 정확히)
t1-base$ cp -a ~/home-iot-new/home-iot/. ~/home-iot/
t1-base$ ls                                    # README.md deploy services web ... 보이면 OK

t1-base$ git add -A
t1-base$ git status                            # 바뀐/지워진/새 파일 목록 확인
t1-base$ git commit -m "chore: 팀 최종 소스로 전체 교체 + 로컬 클러스터(10.10.31.x) 설정"
t1-base$ git push -u origin chore/replace-final-source
```

- push 할 때 Username/Password 를 물으면: Username `sooyeong-lee`, Password 에 **3단계 토큰** (GitHub 비밀번호 아님)

이어서 브라우저에서:

1. `https://github.com/sooyeong-lee/home-iot` 접속 → 노란 띠의 **Compare & pull request** 클릭
2. base: `main` ← compare: `chore/replace-final-source` 인지 확인 → **Create pull request**
3. PR 화면 아래 자동 검사(pr-check)가 끝나길 기다림 (초록 ✓ 권장, 결과만 표시라 머지를 막지는 않음)
4. **Squash and merge** → **Confirm squash and merge** → **Delete branch**

t1-base 도 main 으로 돌아와 맞춰 둡니다.

```bash
t1-base$ git checkout main && git pull
t1-base$ git branch -D chore/replace-final-source
t1-base$ cp ~/home-iot-backup-*/.env ~/home-iot/ 2>/dev/null || echo ".env 없음 (괜찮음)"   # 로컬 전용 파일 되돌리기
```

### 5-1. Jenkins 빌드 확인

머지 후 2분 안에 `http://10.10.31.20:8090` 대시보드에서 Jenkins 작업 7개가 시작됩니다. 각각 다음 순서로 진행됩니다.

`시작 조건 → 준비 → 테스트 → 빌드 → 스캔 → 올리기 → 배포 PR`

- 끝나면 GitHub **Pull requests → Closed** 에 `deploy(dev): <서비스> sha-xxxxxxx` PR이 Jenkins 이름으로 자동 머지되어 있습니다
- `deploy/overlays/dev/kustomization.yaml` 의 `newTag: latest` 가 서비스마다 `sha-xxxxxxx` 로 바뀝니다
- 어떤 작업이 회색(**NOT_BUILT**, "변경 없음")으로 끝났다면 그 작업에서 **지금 빌드(Build Now)** 를 누릅니다 (손으로 누르면 변경이 없어도 빌드함)
- 처음 빌드는 오래 걸립니다 (서비스당 수 분)

**7개 작업이 모두 초록(성공)** 이 된 뒤 다음 단계로 갑니다. 이미지가 GHCR에 있어야 클러스터가 받을 수 있습니다.

---

## 6. DB 준비 (t1-loc-db 10.10.31.10)

### 6-1. 클러스터에서 DB에 접속할 수 있는지 확인 (db$)

```bash
PS> ssh lab@10.10.31.10
db$ sudo -u postgres psql -c "SHOW listen_addresses;"       # '*' 또는 10.10.31.10 이 포함되어야 함
db$ sudo grep -v '^#' /etc/postgresql/*/main/pg_hba.conf | grep -v '^$'
```

`pg_hba.conf` 에 아래 줄이 없으면 맨 아래에 추가하고 재시작합니다. (10.10.31.x 전체에서 접속 허용)

```bash
db$ ls /etc/postgresql/                         # 버전 숫자 확인 (예: 16)
db$ echo "host  homeiot  all  10.10.31.0/24  scram-sha-256" | sudo tee -a /etc/postgresql/16/main/pg_hba.conf
db$ sudo systemctl restart postgresql
```

- 버전이 16이 아니면 경로의 `16` 을 `ls` 결과 숫자로 바꿉니다
- DB `homeiot` 와 서비스용 계정이 아직 없다면 (있으면 건너뜀):

```bash
db$ sudo -u postgres psql -c "CREATE USER <DB계정> WITH PASSWORD '<DB비밀번호>';"
db$ sudo -u postgres psql -c "CREATE DATABASE homeiot OWNER <DB계정>;"
```

### 6-2. 테이블 만들기 (t1-base$)

최종 소스는 세대(동·호수) 구조로 바뀌어서, **dev 스키마를 지우고 새로 만듭니다** (로컬 테스트 데이터는 사라짐).

```bash
t1-base$ sudo apt-get install -y postgresql-client     # psql 이 없을 때만
t1-base$ export PGHOST=10.10.31.10 PGUSER=<DB계정> PGDATABASE=homeiot
t1-base$ read -s PGPASSWORD; export PGPASSWORD          # DB 비밀번호 입력
t1-base$ psql -c "SELECT 1;"                            # 1 이 나오면 접속 OK

t1-base$ cd ~/home-iot
t1-base$ psql -c "DROP SCHEMA IF EXISTS dev CASCADE;"
t1-base$ psql -v schema=dev -f db/schema.sql
```

샘플 데이터(데모 계정 2개)가 필요하면 `docs/db-seed.md` 3절을 따라 하되, `-v schema=local` 대신 **-v schema=dev** 로 바꿔 실행합니다.

```bash
t1-base$ unset PGPASSWORD
```

---

## 7. 로컬 클러스터 준비물 확인 (cp$)

```bash
PS> ssh lab@10.10.31.11
cp$ kubectl get nodes                           # 3대 모두 Ready
cp$ kubectl -n metallb-system get ipaddresspool # ① MetalLB
cp$ kubectl get gatewayclass                    # ② Envoy Gateway (없어도 됨 — 우리 소스가 eg 를 만듦)
cp$ kubectl -n envoy-gateway-system get pods    # ② Envoy Gateway 파드
cp$ kubectl -n argocd get pods                  # ③ Argo CD
```

> **Argo CD가 이미 `https://10.10.31.100` 에서 떠 있으므로 ① MetalLB와 ③ Argo CD는 설치되어 있습니다.** 아래 두 가지만 확인합니다.
>
> - MetalLB 풀에 **남는 IP** 가 있어야 Gateway가 주소를 받습니다: `kubectl -n metallb-system get ipaddresspool -o yaml | grep -A3 addresses`
>   (모니터링을 쓸 거라면 10.10.31.120 · 10.10.31.121 도 이 범위 안에 있어야 함)
> - `kubectl -n envoy-gateway-system get pods` 가 비어 있으면 ② Envoy Gateway만 설치합니다.

**셋 다 이미 있으면 8단계로** 넘어갑니다. 없는 것만 설치합니다.

### ① MetalLB (외부 IP 나눠 주는 역할)

```bash
cp$ kubectl apply -f https://raw.githubusercontent.com/metallb/metallb/v0.16.0/config/manifests/metallb-native.yaml
cp$ kubectl -n metallb-system wait --for=condition=Ready pod --all --timeout=180s

cp$ cat <<'EOF' | kubectl apply -f -
apiVersion: metallb.io/v1beta1
kind: IPAddressPool
metadata:
  name: local-pool
  namespace: metallb-system
spec:
  addresses:
    - 10.10.31.100-10.10.31.130
---
apiVersion: metallb.io/v1beta1
kind: L2Advertisement
metadata:
  name: local-l2
  namespace: metallb-system
spec:
  ipAddressPools: [local-pool]
EOF
```

- 10.10.31.100~130 은 다른 VM이 쓰지 않는 주소여야 합니다 (VM들은 .10 ~ .20 사용). 지금은 Argo CD가 .100 을 쓰고 있으므로 이 풀이 이미 있다면 새로 만들지 않습니다

### ② Envoy Gateway (외부 입구)

```bash
cp$ helm version                                 # 없으면: curl -fsSL https://raw.githubusercontent.com/helm/helm/main/scripts/get-helm-3 | bash
cp$ helm install eg oci://docker.io/envoyproxy/gateway-helm --version v1.6.7 \
      -n envoy-gateway-system --create-namespace
cp$ kubectl -n envoy-gateway-system wait --for=condition=Available deploy/envoy-gateway --timeout=180s
```

### ③ Argo CD (Git → 클러스터 자동 배포)

```bash
cp$ kubectl create namespace argocd
cp$ kubectl apply -n argocd --server-side -f https://raw.githubusercontent.com/argoproj/argo-cd/stable/manifests/install.yaml
cp$ kubectl -n argocd wait --for=condition=Ready pod --all --timeout=300s
```

---

## 8. 비밀값(Secret) 등록 (cp$)

비밀값은 Git에 올리지 않고 클러스터에 직접 넣습니다.

### 8-0. (예전에 손으로 배포한 적이 있다면만) home-iot 네임스페이스 비우기

```bash
cp$ kubectl get ns home-iot                     # NotFound 면 건너뜀
cp$ kubectl delete ns home-iot                  # 예전 수동 배포가 있었을 때만. 안의 모든 것이 지워짐
```

- 지우면 Gateway도 새로 만들어져 지금 주소(10.10.31.103)가 다른 주소로 바뀔 수 있습니다. 10단계에서 다시 확인합니다
- `kubectl -n argocd get applications` 에 `home-iot-dev` 가 이미 있으면 Argo CD가 관리 중인 것이므로 **지우지 않습니다**

### 8-1. Secret 3개

```bash
cp$ kubectl create namespace home-iot

# ① 이미지 받기용 (GHCR 패키지는 기본 비공개)
cp$ read -s GH_TOKEN                             # 3단계 토큰
cp$ kubectl -n home-iot create secret docker-registry ghcr-pull \
      --docker-server=ghcr.io --docker-username=sooyeong-lee --docker-password="$GH_TOKEN"

# ② DB · MQTT 계정 (MQTT 계정은 새로 정하는 값. 아무 이름/비밀번호나 정해서 넣으면 됨)
cp$ kubectl -n home-iot create secret generic home-iot-secrets \
      --from-literal=DB_USER='<DB계정>' \
      --from-literal=DB_PASSWORD='<DB비밀번호>' \
      --from-literal=MQTT_USERNAME='homeiot' \
      --from-literal=MQTT_PASSWORD='<MQTT비밀번호>'

# ③ 로그인 토큰 서명 키 (RSA 개인키 새로 만들기)
cp$ openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out /tmp/jwt.pem
cp$ kubectl -n home-iot create secret generic auth-jwt --from-file=JWT_PRIVATE_KEY=/tmp/jwt.pem
cp$ rm /tmp/jwt.pem

cp$ kubectl -n home-iot get secret              # ghcr-pull, home-iot-secrets, auth-jwt 3개 보이면 OK
```

### 8-2. DB 주소(EndpointSlice) 적용

이 파일은 Argo CD가 관리하지 않아 손으로 한 번 넣습니다. t1-base 에서 cp 로 파일을 보냅니다.

```bash
t1-base$ cd ~/home-iot
t1-base$ scp deploy/external/postgres-endpointslice.yaml deploy/argocd/home-iot-dev.yaml lab@10.10.31.11:~/

cp$ kubectl apply -f ~/postgres-endpointslice.yaml
cp$ kubectl -n home-iot get endpointslice       # postgres-external  10.10.31.10 보이면 OK
```

---

## 9. Argo CD에 앱 등록 → 자동 배포 (cp$)

### 9-0. Argo CD 웹 로그인 (윈도우 브라우저)

1. `https://10.10.31.100` 접속 → "연결이 비공개로 설정되어 있지 않습니다" 경고가 나오면 **고급 → 10.10.31.100(으)로 이동** (자체 인증서라 정상)
2. Username: `admin`, Password: 아래 명령으로 확인 (비밀번호를 바꾼 적이 있으면 바꾼 값)

```bash
cp$ kubectl -n argocd get secret argocd-initial-admin-secret -o jsonpath='{.data.password}' | base64 -d; echo
```

- `NotFound` 가 나오면 처음 비밀번호를 이미 바꾸고 지운 것입니다 → 바꾼 비밀번호로 로그인

### 9-1. 저장소가 비공개(Private)라면 Argo CD에 접속 정보 등록

공개(Public) 저장소면 건너뜁니다. 아래 명령 대신 웹에서 해도 됩니다:
**Settings → Repositories → + CONNECT REPO** → Connection method: VIA HTTPS, Type: git, Project: default,
Repository URL: `https://github.com/sooyeong-lee/home-iot.git`, Username: `sooyeong-lee`, Password: 3단계 토큰 → **CONNECT** → CONNECTION STATUS 가 `Successful` 이면 OK

```bash
cp$ kubectl -n argocd create secret generic repo-home-iot \
      --from-literal=type=git \
      --from-literal=url=https://github.com/sooyeong-lee/home-iot.git \
      --from-literal=username=sooyeong-lee \
      --from-literal=password="$GH_TOKEN"
cp$ kubectl -n argocd label secret repo-home-iot argocd.argoproj.io/secret-type=repository
cp$ unset GH_TOKEN
```

### 9-2. 앱 등록

```bash
cp$ kubectl apply -f ~/home-iot-dev.yaml
cp$ kubectl -n argocd get applications          # home-iot-dev  Synced  Healthy 가 될 때까지 몇 분
cp$ kubectl -n home-iot get pods -w             # 모두 Running 1/1 이 되면 Ctrl+C
```

웹(`https://10.10.31.100`)에서도 **Applications → home-iot-dev** 카드가 `Healthy` · `Synced` 로 보이면 OK입니다.
카드를 누르면 서비스별 파드가 나무 모양으로 보이고, 빨간/노란 표시를 누르면 원인 메시지를 볼 수 있습니다.

---

## 10. 접속 확인

```bash
cp$ kubectl -n envoy-gateway-system get svc     # TYPE LoadBalancer 줄(envoy-home-iot-home-iot-…)의 EXTERNAL-IP → 10.10.31.103
cp$ GW_IP=$(kubectl -n envoy-gateway-system get svc -l gateway.envoyproxy.io/owning-gateway-name=home-iot \
      -o jsonpath='{.items[0].status.loadBalancer.ingress[0].ip}'); echo $GW_IP
cp$ curl -s -o /dev/null -w '%{http_code}\n' http://$GW_IP/   # 200 이면 OK
```

윈도우 브라우저에서 **http://10.10.31.103/** (사용자 화면) 을 엽니다.

| 주소 | 용도 |
|---|---|
| `http://10.10.31.103` | 사용자 화면 (Gateway) |
| `https://10.10.31.100` | Argo CD |
| `http://10.10.31.20:8090` | Jenkins |

- `GW_IP` 가 10.10.31.103 이 아니면 Gateway가 새로 만들어지며 주소가 바뀐 것입니다. 나온 주소로 접속하고, 부하 테스트는 `BASE_URL=http://<새 주소>` 를 붙여 실행합니다
- EXTERNAL-IP 가 `<pending>` 이면 MetalLB 풀에 남는 IP가 없는 것입니다 (12단계 표)

---

## 11. 이후 소스를 고쳤을 때 (PR → 머지 → Jenkins → Argo CD)

```bash
t1-base$ cd ~/home-iot
t1-base$ git checkout main && git pull              # 꼭 먼저! Jenkins가 main에 태그를 계속 올림
t1-base$ git checkout -b fix/<한-일>                 # 예: fix/simulator-elevator
# ... 소스 수정 ...
t1-base$ git add -A
t1-base$ git commit -m "fix: <무엇을 고쳤는지>"
t1-base$ git push -u origin fix/<한-일>
```

1. GitHub에서 **Compare & pull request → Create pull request → Squash and merge → Delete branch**
2. 2분 안에 바뀐 서비스의 Jenkins 작업만 시작 → 성공하면 배포 PR이 자동 머지됨
3. Argo CD가 약 3분 안에 클러스터에 반영 (`kubectl -n home-iot get pods` 로 새 파드 확인)

```bash
t1-base$ git checkout main && git pull && git branch -D fix/<한-일>    # 정리
```

- `deploy/overlays/dev/kustomization.yaml` 의 태그는 **Jenkins가 관리**하므로 손으로 고치지 않습니다
- 급하면 cp 에서 Argo CD에 바로 확인시킵니다:
  `kubectl -n argocd annotate application home-iot-dev argocd.argoproj.io/refresh=normal --overwrite`

---

## 12. 자주 나는 문제

| 증상 (`kubectl -n home-iot get pods`) | 원인 | 해결 |
|---|---|---|
| `ImagePullBackOff` | ghcr-pull 없음 · 토큰 권한 부족 · Jenkins 빌드 전/실패로 이미지 없음 | 8-1 ① 다시, 5-1 에서 7개 작업 성공 확인 |
| `CreateContainerConfigError` | Secret 이름/키 오타 | `kubectl -n home-iot describe pod <파드>` 맨 아래 Events 확인 → 8-1 다시 |
| `Running 0/1` 이 계속 (준비 안 됨) | DB 접속 실패 | 8-2 EndpointSlice 확인, 6-1 pg_hba · 비밀번호 확인, `kubectl -n home-iot logs deploy/device` |
| Gateway EXTERNAL-IP 가 `<pending>` | MetalLB 풀 없음 | 7단계 ① |
| Argo CD 앱이 `Unknown` / `ComparisonError` | 비공개 저장소 접속 정보 없음 | 9-1 |

Jenkins 쪽 문제 (`http://10.10.31.20:8090` → 작업 → 해당 빌드 → **Console Output** 맨 아래를 봅니다)

| 증상 | 원인 | 해결 |
|---|---|---|
| 머지했는데 빌드가 안 시작됨 | 작업의 저장소 주소 · 브랜치가 다름, 또는 첫 확인 전 | 4-2 확인, 작업에서 **지금 빌드** |
| 회색 NOT_BUILT "변경 없음" | 그 서비스 폴더가 이번 커밋에서 안 바뀜 (정상) | 꼭 빌드하려면 **지금 빌드** |
| 올리기 단계 `denied` / `unauthorized` | `github` 자격 증명 토큰에 write:packages 없음 | 3단계 토큰으로 4-1 `github` 업데이트 |
| 스캔 단계 실패 | 이미지에 고칠 수 있는 CRITICAL 취약점 | Console Output 의 패키지 이름 확인 → 버전 올려서 다시 PR |
| 배포 PR 단계 "자동 머지 실패" | 5분 안에 PR 검사가 안 끝남 | GitHub에서 그 deploy PR 을 직접 **Squash and merge** |
| `kustomize: not found` | Jenkins 서버에 kustomize 없음 | 4-3 확인 후 설치 |

---

## 부록. 팀 저장소 대비 바꾼 파일

| 파일 | 바꾼 곳 | 전 → 후 |
|---|---|---|
| `deploy/base/*/deployment.yaml`, `deploy/base/web/web.yaml`, `web-nginx.yaml` | `image:` | `ghcr.io/ktcloud-cloudnative-2026/team01-visionus/…` → `ghcr.io/sooyeong-lee/home-iot/…` |
| `deploy/overlays/dev/kustomization.yaml` | `images:` 의 `name` · `newTag` | 팀 이미지 이름 · `sha-…` → 내 이미지 이름 · `latest` (첫 Jenkins 빌드 후 `sha-…` 로 바뀜) |
| `deploy/overlays/prod/kustomization.yaml` | 맨 위 주석, `images:` name | 로컬에선 미사용 표시 · 내 이미지 이름 |
| `deploy/external/postgres-endpointslice.yaml` | `addresses` | `10.10.21.10` → `10.10.31.10` |
| `deploy/base/infra/postgres-service.yaml` | 1행 주석 | t1-db → t1-loc-db 10.10.31.10 |
| `deploy/argocd/home-iot-dev.yaml` | `repoURL`, 1행 주석 | 팀 저장소 → `https://github.com/sooyeong-lee/home-iot.git` |
| `deploy/argocd/home-iot-prod.yaml` | `repoURL`, 2행 주석 추가 | 팀 저장소 → 내 저장소, "적용하지 마세요" |
| `deploy/monitoring/monitoring-dev.yaml` | `repoURL`, `loadBalancerIPs` | 팀 저장소 → 내 저장소, `10.10.21.120/121` → `10.10.31.120/121` |
| `deploy/monitoring/monitoring-prod.yaml` | 같음 + 주석 | `10.10.21.220/221` → `10.10.31.220/221` (미사용) |
| `services/*/Jenkinsfile`, `web/Jenkinsfile` | `ORG_REPO`, `IMAGE`, 커밋 메일 | 팀 저장소 · 팀 GHCR → `sooyeong-lee/home-iot` · `ghcr.io/sooyeong-lee/home-iot/…` |
| `scripts/deploy-history.sh` | `REPO` 기본값 | → `sooyeong-lee/home-iot` |
| `load/capacity.js`, `load/capacity-cleanup.js` | `const BASE = ...` 줄, `실행 (t1-ci)` 주석 | `http://10.10.21.100` → `http://10.10.31.103` (로컬 Gateway), t1-ci → t1-base |
| `services/*/Jenkinsfile`, `web/Jenkinsfile` | 15행(web 18행) `pollSCM` 주석 | `t1-ci는 내부망` → `로컬 Jenkins는 t1-base 10.10.31.20:8090` |
| `.github/workflows/pr-check.yml` | 2행 주석 | `Jenkins(t1-ci)` → `Jenkins(로컬: t1-base 10.10.31.20:8090)` |
| `scripts/local-build-push.sh` | 새 파일 | 비상용: Jenkins가 고장났을 때 t1-base 에서 직접 빌드 · 올리기 · 태그 반영 (평소엔 안 씀) |
| `docs/local-deploy-guide.md` | 새 파일 | 이 문서 |

`docs/` 의 다른 문서들은 팀 서버(10.10.21.x) 기준 기록이라 그대로 두었습니다.
