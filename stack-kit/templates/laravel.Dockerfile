ARG PHP_VERSION=8.2
FROM php:${PHP_VERSION}-fpm-bookworm

ARG APP_UID=1000
ARG APP_GID=1000

RUN apt-get update && apt-get install -y --no-install-recommends \
        git unzip zip curl default-mysql-client postgresql-client \
        libzip-dev libpng-dev libjpeg62-turbo-dev libfreetype6-dev libwebp-dev libicu-dev libpq-dev \
    && docker-php-ext-configure gd --with-freetype --with-jpeg --with-webp \
    && docker-php-ext-install -j"$(nproc)" pdo_mysql mysqli pdo_pgsql pgsql gd zip bcmath intl exif pcntl sockets opcache \
    && rm -rf /var/lib/apt/lists/*

COPY --from=composer:2 /usr/bin/composer /usr/bin/composer
ENV COMPOSER_HOME=/tmp/composer

# samakan uid/gid www-data dengan user di server -> file hasil container bukan milik root
RUN groupmod -o -g ${APP_GID} www-data && usermod -o -u ${APP_UID} -g ${APP_GID} www-data

COPY php.ini /usr/local/etc/php/conf.d/99-app.ini
WORKDIR /var/www
EXPOSE 9000
