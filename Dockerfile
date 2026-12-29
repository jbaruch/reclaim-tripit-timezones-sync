FROM node:26.14.0-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb

ENV TRIPIT_ICAL_URL=""
ENV RECLAIM_API_TOKEN=""
ENV TELEGRAM_BOT_TOKEN=""
ENV TELEGRAM_CHAT_ID=""
ENV SNS_TOPIC_ARN=""
ENV GOOGLE_CLIENT_ID=""
ENV GOOGLE_CLIENT_SECRET=""
ENV GOOGLE_REFRESH_TOKEN=""
ENV OOO_GOOGLE_CALENDAR_ID=""
ENV TRIPIT_IGNORE_TRIPS=""
ENV TRIPIT_IGNORE_KEYWORDS=""

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev

COPY . .

# Run sync once at startup, then daily at 3:00 AM via crond
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

CMD ["/entrypoint.sh"]
