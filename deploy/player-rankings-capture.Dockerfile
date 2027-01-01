# Pin a clean Python 3.11 base by digest. Do not derive from an older capture
# image: private SDK resources would remain recoverable in inherited layers.
ARG BASE_IMAGE=python:3.11-slim-bookworm
FROM ${BASE_IMAGE}
USER root
RUN sed -i '/^mozilla\/emSign_ECC_Root_CA_-_G3.crt$/s/^/!/' /etc/ca-certificates.conf \
    && update-ca-certificates

WORKDIR /app
COPY tools/growth-export-requirements.txt /app/requirements.txt
COPY tools/python-security-requirements.txt /tmp/python-security-requirements.txt
RUN python -m pip install --require-hashes -r /tmp/python-security-requirements.txt \
    && python -m pip install --no-cache-dir -r /app/requirements.txt
COPY backend/__init__.py backend/player_rankings.py backend/arena_rankings.py backend/arena_live.py backend/arena_population.py /app/backend/
COPY tools/collect_player_rankings.py tools/growth_login.py tools/game_service_status.py tools/global_game_config.py tools/growth_export.py tools/import_player_rankings.py /app/tools/
COPY tools/ranking_regions.py tools/ranking_finalizations.py tools/login_guard.py tools/ranking_sessions.py tools/ranking_worker.py /app/tools/
COPY tools/arena_public.py tools/arena_live.py tools/arena_population.py tools/collect_arena_rankings.py tools/import_arena_rankings.py tools/arena_assets.py tools/arena_content.py tools/arena_trends.py /app/tools/
COPY tools/resource_pipeline/__init__.py tools/resource_pipeline/localization.py tools/resource_pipeline/models.py /app/tools/resource_pipeline/
# SDK resources and account credentials are supplied only as runtime read-only mounts.
RUN mkdir -p /data/observations/global-hmt /state /run/ranking-credentials /run/ranking-sdk
ENV GRPC_DEFAULT_SSL_ROOTS_FILE_PATH=/etc/ssl/certs/ca-certificates.crt
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 CREDENTIALS_DIRECTORY=/run/ranking-credentials
USER 10001:10001
ENTRYPOINT ["python", "-m", "tools.collect_player_rankings"]
