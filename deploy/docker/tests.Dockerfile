ARG BUILD_REVISION
FROM apptrek-lab:${BUILD_REVISION}
USER root
COPY backend/requirements-dev.txt /app/
RUN pip install --no-cache-dir -r requirements-dev.txt
USER appuser
