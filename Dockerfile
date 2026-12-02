# 多阶段构建：stage 1 - 构建阶段
FROM oven/bun:1.3.14 AS builder

WORKDIR /app

# 复制项目文件
COPY package.json bun.lock tsconfig.json vite.config.ts index.html ./
COPY src ./src

# 安装依赖（分开 install 避免后续步骤 OOM）
RUN bun install --frozen-lockfile

# 前端构建（单独 RUN 层，减少峰值内存）
RUN bun x vite build

# 后端构建：把 heic-decode / libheif-js 留在 node_modules，避免把 wasm 胶水打进 cli.js
RUN bun run build:server

# 多阶段构建：stage 2 - 精简运行时外部依赖（仅安装后端外部原生/wasm 模块，避免打包 300MB+ 前端与 Playwright 依赖）
FROM oven/bun:1.3.14 AS runtime-deps

WORKDIR /runtime
RUN printf '{"name":"vmd-runtime","private":true,"dependencies":{"sharp":"^0.35.4","heic-decode":"^2.1.0"}}\n' > package.json \
  && bun install --production

# 多阶段构建：stage 3 - 精简运行阶段（非 root 运行 + 健康探针）
FROM oven/bun:1.3.14-slim

WORKDIR /app

COPY --from=runtime-deps /runtime/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

# 默认工作区（多挂载模式读取 .vmd-config.json）并移交非 root 用户权限
RUN mkdir -p /workspace && chown -R bun:bun /app /workspace

# 标记 Docker 环境：禁用浏览器自启；可选图片转码默认关闭（NAS 扛不住 sharp）
ENV DOCKER_CONTAINER=true

USER bun

EXPOSE 8888

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:8888/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["bun", "dist/cli.js"]
CMD ["--workspace", "/workspace", "--port", "8888", "--host", "0.0.0.0"]
