FROM node:22-slim
RUN npm install -g @anthropic-ai/claude-code && npm cache clean --force
WORKDIR /app
COPY server.js .
USER node
ENV HOST=0.0.0.0 PORT=8082 CLAUDE_CWD=/workspace
EXPOSE 8082
CMD ["node", "server.js"]
