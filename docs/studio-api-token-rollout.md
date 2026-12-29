# API token rollout

Deploy the additive ApiTokenAlgorithm migration, then update all public and Studio readers before issuing new keys. A v2 bearer string carries a fresh 16-byte salt and 32-byte random secret. Only the v2-prefixed PBKDF2-HMAC-SHA512 result (220,000 iterations, 64 bytes) is stored. Do not log bearer values. Rate-limit credential attempts at ingress and monitor Node worker pool utilization.

Existing SHA512 records remain read-only for compatibility with active presigned embeds. Rotate by creating a replacement, switching consumers and revoking the old key after outstanding embeds expire. Older server releases cannot verify v2 keys. Keep the new readers during rollback. No new service secret is required.
