FROM node:22-alpine

WORKDIR /app

COPY package*.json ./
RUN npm install --production

COPY index.js ./
COPY web ./web

# 平台（Koyeb / Sealos / Render 等）会通过 PORT 环境变量注入端口
ENV PORT=3000
EXPOSE 3000

CMD ["node", "index.js"]
