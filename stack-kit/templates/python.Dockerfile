# Django / FastAPI / Flask / Streamlit. Context = folder app; perintah jalan diisi stack.sh (command: di compose)
ARG PY=3.12
FROM python:${PY}-slim

ARG EXTRA=""
ARG APP_UID=1000
ARG APP_GID=1000
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1 HOME=/tmp
WORKDIR /app

# ponytail: COPY seluruh app sebelum pip -> tiap deploy memasang ulang dependensi; pisah requirements bila build terasa lambat
COPY --chown=${APP_UID}:${APP_GID} . .

# mysqlclient / psycopg2 (pgsql; varian -binary tidak perlu) butuh compiler + header database; hanya dipasang bila dipakai
RUN deps="$(cat requirements*.txt pyproject.toml Pipfile 2>/dev/null)"; need=""; \
    if echo "$deps" | grep -qi mysqlclient; then need="$need default-libmysqlclient-dev pkg-config"; fi; \
    if echo "$deps" | grep -qiE 'psycopg2([^-]|$)'; then need="$need libpq-dev"; fi; \
    if [ -n "$need" ]; then \
      apt-get update && apt-get install -y --no-install-recommends build-essential $need \
      && rm -rf /var/lib/apt/lists/*; \
    fi \
    && if [ -f requirements.txt ]; then pip install -r requirements.txt; \
       elif [ -f pyproject.toml ]; then pip install .; \
       elif [ -f Pipfile ]; then pip install pipenv && pipenv install --system --deploy; fi \
    && if [ -n "$EXTRA" ]; then pip install $EXTRA; fi

# Django: file statis dikumpulkan ke STATIC_ROOT (disajikan app sendiri, mis. whitenoise)
RUN if [ -f manage.py ]; then python manage.py collectstatic --noinput >/dev/null 2>&1 || echo "collectstatic dilewati (STATIC_ROOT belum diisi?)"; fi

USER ${APP_UID}:${APP_GID}
EXPOSE 8000
