<!--tenet-crossings design-->
# Bookshop orders: border crossings

"Design rules" is what the design satisfies. No firewall's real rules are read, so each is to validate.

## Border crossings

| From | To | Protocol | Firewall | Design rules | Real firewall | Why |
|---|---|---|---|---|---|---|
| Order service (staging) | Order data (Production) | TLS | none | failed | to validate | SEC-ZONE-01 Non-production never reaches production \[orders-staging.api -\> orders-prod.db\] |
| Shoppers | Web shop (Production) | HTTPS | Edge firewall | to validate | to validate | SEC-ZONE-02, SEC-ZONE-03, SEC-ZONE-04 not asked for |
| Support staff | Web shop (Production) | HTTPS | Edge firewall | to validate | to validate | SEC-ZONE-02, SEC-ZONE-03, SEC-ZONE-04 not asked for |
| Sign-in service | Web shop (Production) | HTTPS | none | to validate | to validate | SEC-ZONE-02, SEC-ZONE-03, SEC-ZONE-04 not asked for |
| Order service (Production) | Payment provider | HTTPS | none | to validate | to validate | SEC-ZONE-02, SEC-ZONE-03, SEC-ZONE-04 not asked for |
| Order service (Production) | Old warehouse | SFTP | none | to validate | to validate | SEC-ZONE-02, SEC-ZONE-03, SEC-ZONE-04 not asked for |
| Order service (Production) | New warehouse | HTTPS | none | to validate | to validate | SEC-ZONE-02, SEC-ZONE-03, SEC-ZONE-04 not asked for |
| Order service (Production) | Courier tracking | HTTPS | none | to validate | to validate | SEC-ZONE-02, SEC-ZONE-03, SEC-ZONE-04 not asked for |
| Support staff | Service desk | HTTPS | none | to validate | to validate | SEC-ZONE-02, SEC-ZONE-03, SEC-ZONE-04 not asked for |
| Web shop (staging) | Order service (staging) | HTTPS | none | to validate | to validate | SEC-ZONE-02, SEC-ZONE-03, SEC-ZONE-04 not asked for |
| Web shop (Production) | Order service (Production) | HTTPS | none | to validate | to validate | SEC-ZONE-02, SEC-ZONE-03, SEC-ZONE-04 not asked for |

## Firewall rules to validate

### Edge firewall

- Shoppers → Web shop (Production) (HTTPS)
- Support staff → Web shop (Production) (HTTPS)

## To validate, by control

Nothing was left unverified by the checks that ran.
