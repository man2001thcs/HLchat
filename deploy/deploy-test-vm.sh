#!/usr/bin/env bash
set +x
set -euo pipefail
cd "$(dirname "$0")/.."

die() { printf '%s\n' "$*" >&2; exit 1; }

tag="test-$(date +%Y%m%d-%H%M)"
check=1
build_only=0
while (($#)); do
  case "$1" in
    -t|--tag) [[ -n ${2:-} ]] || die "Thiếu tag"; tag=$2; shift 2 ;;
    --skip-check) check=0; shift ;;
    --build-only) build_only=1; shift ;;
    -h|--help)
      cat <<'HELP'
Dùng: ./deploy/deploy-test-vm.sh [-t TAG] [--skip-check] [--build-only]
Tag mặc định là test-YYYYMMDD-HHMM.
--skip-check bỏ qua cargo test và npm test cho web, Office bot.
--build-only kiểm tra và build cục bộ, không kết nối VM.
HLCHAT_SERVER_REPO, HLCHAT_WEB_REPO và HLCHAT_OFFICE_BOT_REPO đổi tên repo image.
Deploy đọc VM_HOST, VM_USER, VM_PASSWORD, VM_DEPLOY_FOLDER từ môi trường
hoặc các dòng gán tương ứng trong ~/.bashrc.
Server mới tự chạy DDL trên npc_chat.
HELP
      exit 0 ;;
    *) die "Tham số không hợp lệ (xem --help)" ;;
  esac
done

[[ $tag =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$ ]] || die "Tag Docker không hợp lệ"
server_image="${HLCHAT_SERVER_REPO:-hlchat-server}:$tag"
web_image="${HLCHAT_WEB_REPO:-hlchat-web}:$tag"
office_image="${HLCHAT_OFFICE_BOT_REPO:-hlchat-office-bot}:$tag"

if ((check)); then
  CARGO_HOME=/tmp/hl-r2-cargo cargo test --locked --manifest-path server-rs/Cargo.toml
  npm test -w web -w @hlchat/office-bot
fi

docker build -t "$server_image" server-rs
docker build -t "$web_image" -f web/Dockerfile .
docker build -t "$office_image" -f bots/office/Dockerfile .
docker image inspect --format '{{index .RepoTags 0}} {{.Size}} bytes' "$server_image" "$web_image" "$office_image"
if ((build_only)); then
  printf 'Đã build cục bộ tag %s.\n' "$tag"
  exit 0
fi

# Read only the four VM assignments, using shell quoting as in the ERP script.
for name in VM_HOST VM_USER VM_PASSWORD VM_DEPLOY_FOLDER; do
  if [[ -z ${!name:-} && -f ~/.bashrc ]]; then
    line=$(grep -E "^(export )?$name=" ~/.bashrc | tail -n 1 || true)
    if [[ -n $line ]]; then
      eval "export ${line#export }" >/dev/null 2>&1 || die "Không đọc được $name từ ~/.bashrc"
    fi
  fi
  [[ -n ${!name:-} ]] || die "Thiếu $name (đặt trong môi trường hoặc ~/.bashrc)"
done

work=$(mktemp -d)
target="$VM_USER@$VM_HOST"
ssh_opts=(-o ControlMaster=auto -o "ControlPath=$work/ssh" -o ControlPersist=600
          -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15
          -o PreferredAuthentications=password,keyboard-interactive,publickey
          -o NumberOfPasswordPrompts=1)
cleanup() {
  ssh "${ssh_opts[@]}" -O exit -- "$target" >/dev/null 2>&1 || true
  rm -rf -- "$work"
}
trap cleanup EXIT

cat > "$work/askpass" <<'ASKPASS'
#!/bin/sh
printf '%s\n' "$VM_PASSWORD"
ASKPASS
chmod 700 "$work/askpass"
export VM_PASSWORD SSH_ASKPASS="$work/askpass" SSH_ASKPASS_REQUIRE=force DISPLAY="${DISPLAY:-:0}"

remote() { ssh "${ssh_opts[@]}" -- "$target" "$@"; }
quote() { printf "'%s'" "${1//\'/\'\\\'\'}"; }

remote_dir=$(quote "$VM_DEPLOY_FOLDER")
erp_script=./deploy/compose/deploy-images.sh
remote "cd $remote_dir && test -f .env.images && test -x $erp_script && docker compose version >/dev/null" \
  || die "Không truy cập được compose ERP trên VM. Kiểm tra SSH, Docker Compose, .env.images và $erp_script."
# Check the case arm before either service is updated. The ERP command has no dry run.
remote "cd $remote_dir && grep -Eq '^[[:space:]]*chat-web-image[[:space:]]*\)' $erp_script" \
  || die "ERP trên VM chưa hỗ trợ chat-web-image. Cập nhật deploy-images.sh và compose ERP trước khi deploy HLchat."

for image in "$server_image" "$web_image" "$office_image"; do
  # Image Id khác nhau giữa kho containerd (máy build) và kho cổ điển (VM) → so danh sách lớp RootFS.
  local_id=$(docker image inspect -f '{{json .RootFS.Layers}}' "$image")
  remote_image=$(quote "$image")
  if [[ $(remote "docker image inspect -f '{{json .RootFS.Layers}}' $remote_image 2>/dev/null" || true) == "$local_id" ]]; then
    printf 'VM đã có đúng image %s.\n' "$image"
    continue
  fi
  printf 'Đang chép %s sang VM.\n' "$image"
  docker save "$image" | gzip -1 | remote "bash -o pipefail -c 'gunzip | docker load'" >/dev/null
  [[ $(remote "docker image inspect -f '{{json .RootFS.Layers}}' $remote_image") == "$local_id" ]] \
    || die "Image trên VM không khớp sau khi chép: $image"
done

office_env="OFFICE_BOT_IMAGE=$(quote "$office_image")"
printf 'Server mới tự chạy DDL trên npc_chat.\n'
remote "cd $remote_dir && $office_env ENV_FILE=.env.images $erp_script chat-image $(quote "$server_image")" \
  || die "Tag $tag: ERP không triển khai được server chat."
remote "cd $remote_dir && $office_env ENV_FILE=.env.images $erp_script chat-web-image $(quote "$web_image")" \
  || die "Tag $tag: ERP không triển khai được web chat sau khi đã cập nhật server."

# ERP deploy-images.sh mới có lệnh office-bot-image (đặt OFFICE_BOT_IMAGE vào .env.images + bật profile office) – bản cũ thì bỏ qua.
if remote "cd $remote_dir && grep -q 'office-bot-image)' $erp_script"; then
  remote "cd $remote_dir && ENV_FILE=.env.images $erp_script office-bot-image $(quote "$office_image")" \
    || die "Tag $tag: không triển khai được Office bot."
else
  printf 'Cảnh báo: deploy-images.sh trên VM chưa có lệnh office-bot-image, bỏ qua bước chạy bot.\n' >&2
fi

printf 'Đang chờ chat /readyz.\n'
ready_cmd='docker compose --env-file .env.images -f deploy/compose/docker-compose.images.yml exec -T backend-chat curl -fsS --max-time 3 http://127.0.0.1:17656/readyz'
for ((attempt=1; attempt<=40; attempt++)); do
  if remote "cd $remote_dir && $office_env $ready_cmd" >/dev/null 2>&1; then
    printf 'Đã deploy tag %s. Chat /readyz đạt.\n' "$tag"
    exit 0
  fi
  sleep 5
done
die "Tag $tag: chat /readyz chưa sẵn sàng sau 40 lần thử."
