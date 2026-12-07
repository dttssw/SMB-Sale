#!/bin/sh
# 重启前备份 SQLite 数据库（含 -wal / -shm），只保留最近 10 份。
# 表结构迁移在服务启动时自动执行，没有备份就无法回滚。
#
# 单独成文件而不是写在 .gitlab-ci.yml 的 sh -c 里：GitLab Runner 会把
# 多行 sh -c 脚本折叠成一行（"collapsed multi-line command"），
# if/then 挤在一起直接 syntax error。
#
# 用法（宿主机视角，通过辅助容器执行）：
#   docker run --rm -v /opt:/opt -v "$PWD/scripts:/scripts" alpine:3.20 \
#     sh /scripts/backup-db.sh /opt/smb-sale
set -e

DEPLOY_DIR="${1:-/opt/smb-sale}"
DB="$DEPLOY_DIR/server/data/smb.db"
BACKUP_ROOT="${DEPLOY_DIR}-backups"

if [ ! -f "$DB" ]; then
  echo "未找到数据库 $DB，跳过备份（首次部署）"
  exit 0
fi

d="$BACKUP_ROOT/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$d"
cp -a "$DB"* "$d"/
echo "已备份数据库到 $d"

# 只留最近 10 份
ls -1dt "$BACKUP_ROOT"/*/ 2>/dev/null | tail -n +11 | xargs -r rm -rf
echo "当前备份份数：$(ls -1d "$BACKUP_ROOT"/*/ 2>/dev/null | wc -l)"
