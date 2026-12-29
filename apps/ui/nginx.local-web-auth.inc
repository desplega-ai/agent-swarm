# Same-origin API access for the native-login build only.
location ~ ^/(api(?:/|$)|health$|status(?:/|$)|p/|@swarm/) {
    proxy_pass http://api:3013;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $swarm_connection_upgrade;
    proxy_buffering off;
    proxy_read_timeout 300s;
    proxy_hide_header Cache-Control;
    # Never cache authenticated API responses in a shared browser/proxy.
    add_header Cache-Control "no-store" always;
    add_header X-Content-Type-Options "nosniff" always;
    # Generated HTML and proxied documents must never execute with the
    # dashboard's origin (even when opened directly rather than in an iframe).
    add_header Content-Security-Policy "sandbox allow-scripts allow-forms allow-popups" always;
}
