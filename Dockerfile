# JavaVerse — container image with Node.js AND a JDK.
# The JDK is what makes the built-in code-playground's Run button actually
# compile and run submitted Java (see README.txt: BUILT-IN JAVA IDE).
#
# Build:  docker build -t javaverse .
# Run:    docker run -d -p 3000:3000 --env-file .env -v javaverse_data:/app/data javaverse

FROM node:20-bookworm-slim

# default-jdk-headless gives us javac + java without a desktop/GUI stack.
RUN apt-get update \
 && apt-get install -y --no-install-recommends default-jdk-headless \
 && rm -rf /var/lib/apt/lists/* \
 && javac -version && java -version

WORKDIR /app

# Install dependencies first so this layer is cached when only source files change.
COPY package.json package-lock.json ./
RUN npm install --omit=dev

COPY . .

ENV NODE_ENV=production
ENV PORT=3000
# Override DB_PATH to point inside the mounted volume if you change this, e.g.
# docker run -e DB_PATH=/app/data/javaverse.sqlite ...
EXPOSE 3000
VOLUME ["/app/data"]

CMD ["node", "server.js"]
