FROM mcr.microsoft.com/playwright:v1.50.0-noble

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY server.js ./

# Directory for persistent session cookies (mount a volume here in Dokploy)
RUN mkdir -p /app/data

EXPOSE 3000
CMD ["npm", "start"]