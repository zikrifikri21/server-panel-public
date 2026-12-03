# CodeIgniter 3.0.x tidak kompatibel dengan PHP 8 -> default PHP 7.4 (alpine: repo apk lama tetap tersedia)
ARG PHP_VERSION=7.4
FROM php:${PHP_VERSION}-fpm-alpine

ARG APP_UID=1000
ARG APP_GID=1000

RUN apk add --no-cache shadow libpng-dev libjpeg-turbo-dev freetype-dev libzip-dev postgresql-dev \
    && docker-php-ext-configure gd --with-freetype --with-jpeg \
    && docker-php-ext-install -j"$(nproc)" mysqli pdo_mysql pgsql pdo_pgsql gd zip bcmath opcache \
    && groupmod -o -g ${APP_GID} www-data && usermod -o -u ${APP_UID} -g ${APP_GID} www-data

# CodeIgniter 3 (sess_driver=files, sess_save_path kosong) memakai session.save_path PHP; image php resmi tidak mengisinya
RUN mkdir -p /var/lib/php/sessions && chown www-data:www-data /var/lib/php/sessions && chmod 770 /var/lib/php/sessions

# gagalkan build bila ekstensi penting tidak ada
RUN for m in mbstring curl dom xml xmlwriter mysqli gd zip; do \
      php -m | grep -qix "$m" || { echo "Ekstensi PHP hilang: $m"; exit 1; }; \
    done

COPY php.ini /usr/local/etc/php/conf.d/99-app.ini
WORKDIR /var/www
EXPOSE 9000
