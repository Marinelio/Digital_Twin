FROM node:20-alpine

WORKDIR /app

# Install dependencies first for Docker layer caching
COPY package.json ./
RUN npm install --omit=dev

# Copy application source
COPY server.js ./

EXPOSE 8080

CMD ["node", "server.js"]
