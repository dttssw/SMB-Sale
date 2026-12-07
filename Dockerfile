# SMB 销售工作台 —— 多阶段构建
# 运行时只需要 dependencies（express / better-sqlite3 / multer / cors / react / react-dom），
# vite 等构建工具留在 builder 阶段，最终镜像不含 devDependencies。

# ---------- 构建阶段 ----------
FROM node:22-bookworm-slim AS builder

WORKDIR /app

# better-sqlite3 在无预编译包匹配时会现场编译，需要 python3 + 构建工具链。
# 只在这一阶段装，不进最终镜像。
# apt 源换成阿里云：deb.debian.org 从这台云服务器（腾讯云）拉 8.7MB 的 Packages 列表
# 会卡 6 分钟以上，阿里云镜像实测 0.09s / 1.7MB/s。
RUN sed -i 's|http://deb.debian.org|http://mirrors.aliyun.com|g' /etc/apt/sources.list.d/debian.sources \
  && apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY index.html vite.config.js ./
COPY src ./src
RUN npm run build

# ---------- 运行阶段 ----------
FROM node:22-bookworm-slim AS runner

WORKDIR /app

ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    PORT=3001

# better-sqlite3 是原生模块：直接复用 builder 里已编译好的 node_modules，
# 既不用在运行镜像再装一遍工具链，也保证 ABI 与 node:22 一致。
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY package.json ./
COPY server ./server

# 数据与上传目录在 compose 里挂载宿主机路径；这里先建好空目录兜底，
# 防止没挂载时 express.static / multer 找不到路径直接崩。
RUN mkdir -p /app/server/data /app/server/uploads

EXPOSE 3001

# 探活用 /api/health（server/index.js 已有该端点），curl 在 slim 镜像里没有，
# 所以用 node 自己发请求。
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/index.js"]
