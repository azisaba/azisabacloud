FROM python:3.13-slim
RUN pip install --no-cache-dir PyYAML==6.0.3
WORKDIR /app
COPY files.py forwarding.py entrypoint.sh ./
USER 1000:1000
ENTRYPOINT ["/bin/sh", "/app/entrypoint.sh"]
