FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm install
COPY tsconfig.json ./
COPY migrations ./migrations
COPY src ./src
EXPOSE 4000
CMD ["sh", "-c", "npm run db:migrate && npm run dev"]
