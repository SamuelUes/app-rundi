#!/usr/bin/env bash
# functions-v2/deploy.sh — despliegue API (Cloud Run) + jobs (consumer/scheduler).
#
#   ./deploy.sh                 # todo el flujo (secrets se siembran desde .env)
#   ./deploy.sh api             # solo API
#   ./deploy.sh jobs            # solo jobs + triggers
#
# Env opcionales:
#   BUILD_MODE=auto|local|cloudbuild  build de imágenes (default auto: local
#     si el daemon de docker está activo — go cross-compile + buildx push,
#     $0 en build minutes; si no, Cloud Build remoto reproducible)
#   SKIP_SETUP=1     omite services enable + IAM bindings (re-deploy rápido)
#   SKIP_BUILD=1     omite build de imágenes (reutiliza :latest — p.ej. solo
#                    cambiar frecuencia de un tick: SKIP_BUILD=1 ./deploy.sh jobs)
#
# El .env de este directorio es la fuente: cada deploy carga sus variables,
# crea/actualiza las versiones en Secret Manager SOLO si el valor cambió
# (evita acumular versiones ENABLED facturadas) y solo referencia los
# secretos que tienen valor (LiveKit/PuntoExpress opcionales → skip si vacío).
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"

# --- Carga .env (override por vars ya exportadas en la shell) -----------------
if [[ -f "$DIR/.env" ]]; then
  set -a; # shellcheck disable=SC1091
  source "$DIR/.env"; set +a
fi

PROJECT="${GCP_PROJECT_ID:-${PROJECT:-rundi-dev-2}}"
REGION="${REGION:-us-east1}"
INSTANCE="${INSTANCE:-rundi-db-sql}"
CONN="${INSTANCE_CONNECTION_NAME:-$PROJECT:$REGION:$INSTANCE}"
REPO="rundi-v2"
API_SA="rundi-api@$PROJECT.iam.gserviceaccount.com"
WORKER_SA="rundi-worker@$PROJECT.iam.gserviceaccount.com"
SCHED_SA="rundi-scheduler@$PROJECT.iam.gserviceaccount.com"

# BUILD_MODE: auto (default — local si el daemon de docker está activo, si no
# Cloud Build) | local (go cross-compile + buildx --push, $0 en build minutes)
# | cloudbuild (remoto reproducible, ~E2_HIGHCPU_8 por servicio).
BUILD_MODE="${BUILD_MODE:-auto}"
build() { # $1 = api|consumer|scheduler
  if [[ "${SKIP_BUILD:-}" == "1" ]]; then
    echo "  SKIP_BUILD — reutiliza :latest de $1"; return 0
  fi
  local mode="$BUILD_MODE"
  if [[ "$mode" == "auto" ]]; then
    if docker info >/dev/null 2>&1; then mode=local; else mode=cloudbuild; fi
  fi
  if [[ "$mode" == "local" ]]; then
    build_local "$1"
  else
    gcloud builds submit --config cloudbuild.yaml \
      --substitutions "_SERVICE=$1,_REGION=$REGION" "$DIR"
  fi
}

# build_local — compila el binario para linux/amd64 EN LA MÁQUINA (CGO off,
# dependencias puras — no hay emulación QEMU en arm64) y empaqueta con
# Dockerfile.local (contexto = bin/, ~40MB). Tag extra: sha del commit.
build_local() {
  local tag="$REGION-docker.pkg.dev/$PROJECT/$REPO/$1" rev
  rev="$(git -C "$DIR" rev-parse --short HEAD 2>/dev/null || date +%Y%m%d%H%M%S)"
  mkdir -p "$DIR/bin"
  (cd "$DIR" && GOOS=linux GOARCH=amd64 CGO_ENABLED=0 \
    go build -ldflags="-s -w" -o "bin/$1-linux-amd64" "./cmd/$1")
  if [[ "${DOCKER_AUTH_DONE:-}" != "1" ]]; then
    gcloud auth configure-docker "$REGION-docker.pkg.dev" --quiet
    DOCKER_AUTH_DONE=1
  fi
  docker buildx build --platform linux/amd64 \
    -f "$DIR/Dockerfile.local" --build-arg "SERVICE=$1" \
    -t "$tag:$rev" -t "$tag:latest" --push "$DIR/bin"
}

# ensure_secret <env_var> <secret_name>: crea el secreto si no existe y
# añade una versión solo si el valor del .env difiere del `latest` vigente
# (versionar en cada deploy acumulaba versiones ENABLED ~$0.06/mes c/u).
SECRETS_FLAGS=()
ensure_secret() {
  local var="$1" name="$2"
  local val="${!var:-}"
  [[ -z "$val" ]] && { echo "  $var vacío — $name skip"; return 0; }
  gcloud secrets describe "$name" --project="$PROJECT" >/dev/null 2>&1 \
    || gcloud secrets create "$name" --project="$PROJECT" \
         --replication-policy=automatic --quiet
  local current
  current="$(gcloud secrets versions access latest --secret="$name" \
    --project="$PROJECT" 2>/dev/null || true)"
  if [[ "$current" == "$val" ]]; then
    echo "  $name sin cambios — no se versiona"
  else
    printf '%s' "$val" | gcloud secrets versions add "$name" --project="$PROJECT" \
      --data-file=- --quiet
    echo "  $name actualizado desde $var"
  fi
  SECRETS_FLAGS+=("$var=$name:latest")
}

seed_secrets() {
  # `all` = setup+api+jobs lo llamaba 3 veces (~21 gcloud calls). SECRETS_FLAGS
  # ya queda poblado de la primera pasada — al re-entrar se conserva.
  [[ "${SECRETS_SEEDED:-}" == "1" ]] && return 0
  SECRETS_FLAGS=()
  ensure_secret DB_PASSWORD db-password
  # Cloud Run uses INSTANCE_CONNECTION_NAME; DATABASE_URL would override the connector.
  ensure_secret RIDE_SHARE_SECRET ride-share-secret
  ensure_secret LIVEKIT_URL livekit-url
  ensure_secret LIVEKIT_API_SECRET livekit-api-secret
  ensure_secret LIVEKIT_API_KEY livekit-api-key
  ensure_secret PUNTOEXPRESS_WEBHOOK_TOKEN puntoexpress-token
  ensure_secret APNS_P8_KEY apns-p8-key
  SECRETS_SEEDED=1
}

secrets_arg() {
  ((${#SECRETS_FLAGS[@]})) && printf -- "--set-secrets=%s" "$(IFS=,; echo "${SECRETS_FLAGS[*]}")"
}

# base_env — env vars comunes del API y los jobs. Usa el delimitador `;`
# (--set-env-vars=^;^...) para tolerar comas dentro de valores como
# ADMIN_ALLOWED_ORIGINS. PORT no se propaga: Cloud Run lo inyecta.
base_env() {
  printf '^;^GCP_PROJECT_ID=%s;REGION=%s;INSTANCE_CONNECTION_NAME=%s;DB_NAME=%s;DB_USER=%s;DB_HOST=%s;DB_PORT=%s;DB_SSLMODE=%s;DB_IP_TYPE=%s;DB_POOL_MAX=%s;DB_STATEMENT_TIMEOUT_MS=%s;FIRESTORE_DATABASE_ID=%s;APP_CHECK_ENFORCE=%s;RATE_LIMIT_MODE=%s;RATE_LIMIT_PUBLIC_MODE=%s;RATE_LIMIT_READ_PER_MINUTE=%s;RATE_LIMIT_MUTATION_PER_MINUTE=%s;RATE_LIMIT_RIDES_PER_MINUTE=%s;RATE_LIMIT_RIDE_REQUEST_PER_MINUTE=%s;RATE_LIMIT_NEGOTIATION_PER_MINUTE=%s;RATE_LIMIT_PAYMENTS_PER_MINUTE=%s;RATE_LIMIT_CALLS_PER_MINUTE=%s;RATE_LIMIT_CHATS_PER_MINUTE=%s;RATE_LIMIT_CLIENT_EVENTS_PER_MINUTE=%s;RATE_LIMIT_ARRIVAL_PHOTO_PER_MINUTE=%s;RATE_LIMIT_EMERGENCY_PER_MINUTE=%s;RATE_LIMIT_AVAILABILITY_PER_MINUTE=%s;LOG_LEVEL=%s;FIREBASE_STORAGE_BUCKET=%s;CLOUD_TASKS_QUEUE=%s;CLOUD_TASKS_SA_EMAIL=%s;CLOUD_TASKS_AUDIENCE=%s;OFFER_TTL_SECONDS=%s;GPS_MIN_INTERVAL_MS=%s;PRESENCE_TIMEOUT_SECONDS=%s;MATCH_RADIUS_KM=%s;MATCH_MAX_OFFERS=%s;APNS_TEAM_ID=%s;APNS_KEY_ID=%s;APNS_SANDBOX=%s' \
    "$PROJECT" "$REGION" "$CONN" \
    "${DB_NAME:-rundi}" "${DB_USER:-rundi_app}" "${DB_HOST:-}" \
    "${DB_PORT:-5432}" "${DB_SSLMODE:-disable}" "${DB_IP_TYPE:-public}" \
    "${DB_POOL_MAX:-5}" "${DB_STATEMENT_TIMEOUT_MS:-10000}" \
    "${FIRESTORE_DATABASE_ID:-}" "${APP_CHECK_ENFORCE:-monitor}" "${RATE_LIMIT_MODE:-monitor}" "${RATE_LIMIT_PUBLIC_MODE:-monitor}" \
    "${RATE_LIMIT_READ_PER_MINUTE:-180}" "${RATE_LIMIT_MUTATION_PER_MINUTE:-60}" \
    "${RATE_LIMIT_RIDES_PER_MINUTE:-60}" "${RATE_LIMIT_RIDE_REQUEST_PER_MINUTE:-15}" \
    "${RATE_LIMIT_NEGOTIATION_PER_MINUTE:-30}" "${RATE_LIMIT_PAYMENTS_PER_MINUTE:-30}" \
    "${RATE_LIMIT_CALLS_PER_MINUTE:-30}" "${RATE_LIMIT_CHATS_PER_MINUTE:-60}" \
    "${RATE_LIMIT_CLIENT_EVENTS_PER_MINUTE:-60}" "${RATE_LIMIT_ARRIVAL_PHOTO_PER_MINUTE:-15}" \
    "${RATE_LIMIT_EMERGENCY_PER_MINUTE:-30}" \
    "${RATE_LIMIT_AVAILABILITY_PER_MINUTE:-300}" \
    "${LOG_LEVEL:-info}" "${FIREBASE_STORAGE_BUCKET:-}" \
    "${CLOUD_TASKS_QUEUE:-rundi-tasks}" "${CLOUD_TASKS_SA_EMAIL:-$API_SA}" \
    "${CLOUD_TASKS_AUDIENCE:-${CLOUD_TASKS_OIDC_AUDIENCE:-}}" \
    "${OFFER_TTL_SECONDS:-60}" "${GPS_MIN_INTERVAL_MS:-2500}" \
    "${PRESENCE_TIMEOUT_SECONDS:-90}" "${MATCH_RADIUS_KM:-15}" \
    "${MATCH_MAX_OFFERS:-10}" "${APNS_TEAM_ID:-}" "${APNS_KEY_ID:-}" \
    "${APNS_SANDBOX:-}"
}

do_setup() {
  # SKIP_SETUP=1: re-deploys rápidos sin re-correr services enable + IAM
  # (idempotentes pero ~30s; los bindings no cambian entre deploys).
  [[ "${SKIP_SETUP:-}" == "1" ]] && { echo "SKIP_SETUP — servicios/IAM omitidos"; return 0; }
  gcloud config set project "$PROJECT" >/dev/null
  gcloud services enable run.googleapis.com cloudbuild.googleapis.com \
    artifactregistry.googleapis.com secretmanager.googleapis.com \
    cloudscheduler.googleapis.com cloudtasks.googleapis.com --quiet
  gcloud artifacts repositories create "$REPO" \
    --repository-format=docker --location="$REGION" 2>/dev/null || true

  for sa in rundi-api rundi-worker rundi-scheduler; do
    gcloud iam service-accounts create "$sa" \
      --display-name="rundi-v2 $sa" 2>/dev/null || true
  done
  for r in roles/cloudsql.client roles/datastore.user \
           roles/secretmanager.secretAccessor roles/firebase.admin; do
    gcloud projects add-iam-policy-binding "$PROJECT" \
      --member="serviceAccount:$API_SA" --role="$r" --quiet >/dev/null
    gcloud projects add-iam-policy-binding "$PROJECT" \
      --member="serviceAccount:$WORKER_SA" --role="$r" --quiet >/dev/null
  done

  # signBlob del propio SA: URLs firmadas de Storage (docs/recognize) y
  # CustomToken de firebase-admin (login por dispositivo) — en Cloud Run el
  # ADC no lleva clave privada y ambas firman vía iamcredentials.
  gcloud iam service-accounts add-iam-policy-binding "$API_SA" \
    --member="serviceAccount:$API_SA" --role=roles/iam.serviceAccountTokenCreator --quiet >/dev/null

  # Cloud Tasks: cola + permiso del agente de Tasks para firmar OIDC con el SA
  TASKS_SA="${CLOUD_TASKS_SA_EMAIL:-$API_SA}"
  TASKS_QUEUE="${CLOUD_TASKS_QUEUE:-rundi-tasks}"
  gcloud tasks queues create "$TASKS_QUEUE" --location="$REGION" 2>/dev/null || true
  gcloud tasks queues add-iam-policy-binding "$TASKS_QUEUE" --location="$REGION" \
    --member="serviceAccount:$API_SA" --role=roles/cloudtasks.enqueuer --quiet >/dev/null
  gcloud tasks queues add-iam-policy-binding "$TASKS_QUEUE" --location="$REGION" \
    --member="serviceAccount:$WORKER_SA" --role=roles/cloudtasks.enqueuer --quiet >/dev/null
  gcloud iam service-accounts add-iam-policy-binding "$TASKS_SA" \
    --member="serviceAccount:$API_SA" --role=roles/iam.serviceAccountUser --quiet >/dev/null
  gcloud iam service-accounts add-iam-policy-binding "$TASKS_SA" \
    --member="serviceAccount:$WORKER_SA" --role=roles/iam.serviceAccountUser --quiet >/dev/null
  PNUM=$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')
  gcloud iam service-accounts add-iam-policy-binding "$TASKS_SA" \
    --member="serviceAccount:service-$PNUM@gcp-sa-cloudtasks.iam.gserviceaccount.com" \
    --role=roles/iam.serviceAccountTokenCreator --quiet >/dev/null 2>&1 || true
  # Scheduler: el agente de Cloud Scheduler firma el OIDC con SCHED_SA — sin
  # este binding el tick sale sin token y el run API responde 401.
  gcloud iam service-accounts add-iam-policy-binding "$SCHED_SA" \
    --member="serviceAccount:service-$PNUM@gcp-sa-cloudscheduler.iam.gserviceaccount.com" \
    --role=roles/iam.serviceAccountTokenCreator --quiet >/dev/null 2>&1 || true
  echo "== Secretos desde .env ==" && seed_secrets
}

do_api() {
  seed_secrets
  build api
  gcloud run deploy rundi-api \
    --image "$REGION-docker.pkg.dev/$PROJECT/$REPO/api:latest" \
    --region="$REGION" --service-account="$API_SA" \
    --add-cloudsql-instances="$CONN" \
    --allow-unauthenticated \
    --min-instances=0 --max-instances=10 --concurrency=80 \
    --set-env-vars="$(base_env);ADMIN_ALLOWED_ORIGINS=${ADMIN_ALLOWED_ORIGINS:-};CONSUMER_WAKE_WINDOW_SECONDS=${CONSUMER_WAKE_WINDOW_SECONDS:-15};CONSUMER_WAKE_SHORT_WINDOW_SECONDS=${CONSUMER_WAKE_SHORT_WINDOW_SECONDS:-0}" \
    $(secrets_arg)
  API_URL=$(gcloud run services describe rundi-api --region="$REGION" \
    --format='value(status.url)')
  # API_BASE_URL se auto-inyecta con la URL final (audience OIDC + task targets)
  if [[ -z "${API_BASE_URL:-}" && -n "$API_URL" ]]; then
    gcloud run services update rundi-api --region="$REGION" \
      --update-env-vars="API_BASE_URL=$API_URL" --quiet >/dev/null
  fi
  echo "API_URL=$API_URL"
}

do_jobs() {
  seed_secrets
  build consumer; build scheduler
  gcloud run jobs deploy "rundi-consumer" \
    --image "$REGION-docker.pkg.dev/$PROJECT/$REPO/consumer:latest" \
    --region="$REGION" --service-account="$WORKER_SA" \
    --set-cloudsql-instances="$CONN" --max-retries=0 \
    --set-env-vars="$(base_env);CONSUMER_TRIGGER=wake" \
    $(secrets_arg)
  gcloud run jobs deploy "rundi-consumer-tick" \
    --image "$REGION-docker.pkg.dev/$PROJECT/$REPO/consumer:latest" \
    --region="$REGION" --service-account="$WORKER_SA" \
    --set-cloudsql-instances="$CONN" --max-retries=0 \
    --set-env-vars="$(base_env);CONSUMER_TRIGGER=tick" \
    $(secrets_arg)
  gcloud run jobs deploy "rundi-scheduler" \
    --image "$REGION-docker.pkg.dev/$PROJECT/$REPO/scheduler:latest" \
    --region="$REGION" --service-account="$WORKER_SA" \
    --set-cloudsql-instances="$CONN" --max-retries=0 \
    --set-env-vars="$(base_env);SCHEDULER_ONLY=realtime" \
    $(secrets_arg)
  # Job dedicado a viajes programados: misma imagen del scheduler, solo el
  # sweep de promoción (gracia de 2 min — el tick general de 5 min no basta).
  gcloud run jobs deploy "rundi-programmed" \
    --image "$REGION-docker.pkg.dev/$PROJECT/$REPO/scheduler:latest" \
    --region="$REGION" --service-account="$WORKER_SA" \
    --set-cloudsql-instances="$CONN" --max-retries=0 \
    --set-env-vars="$(base_env);SCHEDULER_ONLY=programmed" \
    $(secrets_arg)
  # Batch work uses the same scheduler image at a lower cadence.
  gcloud run jobs deploy "rundi-maintenance" \
    --image "$REGION-docker.pkg.dev/$PROJECT/$REPO/scheduler:latest" \
    --region="$REGION" --service-account="$WORKER_SA" \
    --set-cloudsql-instances="$CONN" --max-retries=0 \
    --set-env-vars="$(base_env);SCHEDULER_ONLY=maintenance;RECONCILE_WINDOW_MINUTES=${RECONCILE_WINDOW_MINUTES:-420}" \
    $(secrets_arg)
  # El SA de Cloud Tasks invoca jobs: consumer (wakes deduplicados por
  # mutación) y programmed (promoción agendada por viaje).
  for j in consumer programmed; do
    gcloud run jobs add-iam-policy-binding "rundi-$j" \
      --member="serviceAccount:${CLOUD_TASKS_SA_EMAIL:-$API_SA}" \
      --role=roles/run.invoker --region="$REGION" --quiet >/dev/null
  done
  for j in consumer consumer-tick scheduler programmed maintenance; do
    gcloud run jobs add-iam-policy-binding "rundi-$j" \
      --member="serviceAccount:$SCHED_SA" --role=roles/run.invoker \
      --region="$REGION" --quiet >/dev/null
  done
  # Frecuencias de los ticks (cron). Defaults = comportamiento vigente; al
  # validar el modelo on-demand (wake por mutación + poke de pending events)
  # pueden bajarse sin tocar el script:
  #   CONSUMER_TICK_SCHEDULE="* * * * *"  ./deploy.sh jobs  (volver a 1min)
  CONSUMER_TICK_SCHEDULE="${CONSUMER_TICK_SCHEDULE:-*/5 * * * *}"
  SCHEDULER_TICK_SCHEDULE="${SCHEDULER_TICK_SCHEDULE:-*/5 * * * *}"
  PROGRAMMED_TICK_SCHEDULE="${PROGRAMMED_TICK_SCHEDULE:-*/5 * * * *}"
  MAINTENANCE_TICK_SCHEDULE="${MAINTENANCE_TICK_SCHEDULE:-0 */6 * * *}"
  # OAuth (no OIDC): el target es la API de Google run.googleapis.com — para
  # endpoints Google se usa OAuth token con scope cloud-platform; OIDC con
  # audience custom es para invocar servicios propios (Cloud Run services).
  gcloud scheduler jobs create http rundi-consumer-tick \
    --location="$REGION" --schedule="$CONSUMER_TICK_SCHEDULE" \
    --uri="https://$REGION-run.googleapis.com/apis/run.googleapis.com/v1/namespaces/$PROJECT/jobs/rundi-consumer-tick:run" \
    --http-method=POST \
    --oauth-service-account-email="$SCHED_SA" 2>/dev/null \
    || gcloud scheduler jobs update http rundi-consumer-tick \
      --location="$REGION" --schedule="$CONSUMER_TICK_SCHEDULE" \
      --uri="https://$REGION-run.googleapis.com/apis/run.googleapis.com/v1/namespaces/$PROJECT/jobs/rundi-consumer-tick:run" \
      --http-method=POST --oauth-service-account-email="$SCHED_SA"
  gcloud scheduler jobs create http rundi-scheduler-tick \
    --location="$REGION" --schedule="$SCHEDULER_TICK_SCHEDULE" \
    --uri="https://$REGION-run.googleapis.com/apis/run.googleapis.com/v1/namespaces/$PROJECT/jobs/rundi-scheduler:run" \
    --http-method=POST \
    --oauth-service-account-email="$SCHED_SA" 2>/dev/null \
    || gcloud scheduler jobs update http rundi-scheduler-tick \
      --location="$REGION" --schedule="$SCHEDULER_TICK_SCHEDULE" \
      --uri="https://$REGION-run.googleapis.com/apis/run.googleapis.com/v1/namespaces/$PROJECT/jobs/rundi-scheduler:run" \
      --http-method=POST --oauth-service-account-email="$SCHED_SA"
  # Programados: la puntualidad la dan las tasks por viaje (programmed-confirm
  # T-10min / programmed-promo a la hora exacta); este tick cada 5min es solo
  # respaldo por si una task se pierde.
  gcloud scheduler jobs create http rundi-programmed-tick \
    --location="$REGION" --schedule="$PROGRAMMED_TICK_SCHEDULE" \
    --uri="https://$REGION-run.googleapis.com/apis/run.googleapis.com/v1/namespaces/$PROJECT/jobs/rundi-programmed:run" \
    --http-method=POST \
    --oauth-service-account-email="$SCHED_SA" 2>/dev/null \
    || gcloud scheduler jobs update http rundi-programmed-tick \
      --location="$REGION" --schedule="$PROGRAMMED_TICK_SCHEDULE" \
      --uri="https://$REGION-run.googleapis.com/apis/run.googleapis.com/v1/namespaces/$PROJECT/jobs/rundi-programmed:run" \
      --http-method=POST --oauth-service-account-email="$SCHED_SA"
  gcloud scheduler jobs create http rundi-maintenance-tick \
    --location="$REGION" --schedule="$MAINTENANCE_TICK_SCHEDULE" \
    --uri="https://$REGION-run.googleapis.com/apis/run.googleapis.com/v1/namespaces/$PROJECT/jobs/rundi-maintenance:run" \
    --http-method=POST \
    --oauth-service-account-email="$SCHED_SA" 2>/dev/null \
    || gcloud scheduler jobs update http rundi-maintenance-tick \
      --location="$REGION" --schedule="$MAINTENANCE_TICK_SCHEDULE" \
      --uri="https://$REGION-run.googleapis.com/apis/run.googleapis.com/v1/namespaces/$PROJECT/jobs/rundi-maintenance:run" \
      --http-method=POST --oauth-service-account-email="$SCHED_SA"
  echo "Jobs + triggers listos"
}

case "${1:-all}" in
  all)  do_setup; do_api; do_jobs ;;
  api)  do_api ;;
  jobs) do_jobs ;;
  *)    echo "uso: $0 [all|api|jobs]" >&2; exit 2 ;;
esac
