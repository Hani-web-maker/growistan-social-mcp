# Backup runner: pg_dump/pg_restore matching the server (17); rclone for encryption (crypt),
# the off-site copy and the media sync. Design: docs/design/backups.md
FROM postgres:17-alpine
RUN apk add --no-cache bash rclone coreutils
COPY backup.sh restore.sh lib.sh /usr/local/bin/
RUN chmod 0755 /usr/local/bin/backup.sh /usr/local/bin/restore.sh /usr/local/bin/lib.sh
ENTRYPOINT ["/usr/local/bin/backup.sh"]
CMD ["loop"]
