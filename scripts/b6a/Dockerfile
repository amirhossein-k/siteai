FROM node:20-bookworm-slim
WORKDIR /work
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY . .
CMD ["sleep", "infinity"]
