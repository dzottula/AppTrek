FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /app

COPY backend/requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r /app/requirements.txt

COPY backend/ /app/

RUN useradd --create-home --uid 10001 appuser \
    && chown -R appuser:appuser /app
RUN mkdir -p /data/attachments && chown appuser:appuser /data/attachments
USER appuser

ARG BUILD_REVISION=development
LABEL org.opencontainers.image.revision=$BUILD_REVISION
ENV APP_VERSION=$BUILD_REVISION
EXPOSE 8000

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log"]
