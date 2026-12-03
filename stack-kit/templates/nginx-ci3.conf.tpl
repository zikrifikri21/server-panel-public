# CodeIgniter 3: web root = seluruh project. Nginx hanya diberi index.php + folder statis
# (lihat volumes service nginx), jadi *.sql, application/, system/ tidak pernah terekspos.

# Traefik mengirim X-Forwarded-Proto; CI menentukan base_url dari $_SERVER['HTTPS']
map $http_x_forwarded_proto $@VAR@_https {
    default off;
    https   on;
}

server {
    listen 80;
    server_name @SERVERNAMES@;

    # nama container di-resolve per request (DNS docker), bukan saat nginx start: satu app yang containernya
    # belum ada / mati cukup 502 sendiri, tidak membuat nginx gagal start dan semua app ikut mati
    resolver 127.0.0.11 valid=10s ipv6=off;
    set $php_upstream @NAME@:9000;

    root /var/www/@NAME@;
    index index.php;
    charset utf-8;
    client_max_body_size 20M;

    server_tokens off;
    add_header X-Frame-Options "SAMEORIGIN" always;
    add_header X-Content-Type-Options "nosniff" always;

    gzip on;
    gzip_types text/css application/javascript application/json image/svg+xml;

@STATIC@
    location / {
        try_files $uri /index.php?$query_string;
    }

    location = /index.php {
        include snippets/fastcgi.conf;
        fastcgi_param HTTPS $@VAR@_https;
        fastcgi_param CI_ENV production;
        fastcgi_pass $php_upstream;
    }

    location ~ \.php$ { return 404; }
    location ~ /\.(?!well-known).* { deny all; }
}
