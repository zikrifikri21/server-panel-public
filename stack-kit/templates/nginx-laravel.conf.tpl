server {
    listen 80;
    server_name @SERVERNAMES@;

    # nama container di-resolve per request (DNS docker), bukan saat nginx start: satu app yang containernya
    # belum ada / mati cukup 502 sendiri, tidak membuat nginx gagal start dan semua app ikut mati
    resolver 127.0.0.11 valid=10s ipv6=off;
    set $php_upstream @NAME@:9000;

    root /var/www/@NAME@/@ROOT@;
    index index.php;
    charset utf-8;
    client_max_body_size 64M;

    server_tokens off;
    add_header X-Frame-Options "SAMEORIGIN" always;
    add_header X-Content-Type-Options "nosniff" always;

    gzip on;
    gzip_types text/css application/javascript application/json image/svg+xml;

    location / {
        try_files $uri $uri/ /index.php?$query_string;
    }

    # aset hasil build Vite (nama file ber-hash)
    location /build/ {
        expires 1y;
        add_header Cache-Control "public, immutable";
        try_files $uri =404;
    }

    location = /favicon.ico { access_log off; log_not_found off; }
    location = /robots.txt  { access_log off; log_not_found off; }

    location ~ ^/index\.php(/|$) {
        include snippets/fastcgi.conf;
        fastcgi_pass $php_upstream;
    }

    location ~ \.php$ { return 404; }
    location ~ /\.(?!well-known).* { deny all; }
}
