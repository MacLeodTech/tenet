<!--tenet-crossings design-->
# Order system landing zones: border crossings

"Design rules" is what the design satisfies. No firewall's real rules are read, so each is to validate.

## Border crossings

| From | To | Protocol | Firewall | Design rules | Real firewall | Why |
|---|---|---|---|---|---|---|
| Orders API (Staging) | Orders database (Production) | TLS | none | failed | to validate | SEC-ZONE-01 Non-production never reaches production \[shop-staging.api -\> shop-prod.db\]; SEC-ZONE-03 A border crossing passes a firewall \[shop-staging.api -\> shop-prod.db\] |
| Customer | WAF (Staging) | HTTPS | Edge firewall | met | to validate |  |
| Customer | WAF (Pre-production) | HTTPS | Edge firewall | met | to validate |  |
| Customer | WAF (Production) | HTTPS | Edge firewall | met | to validate |  |
| Orders API (Staging) | Scoring service (Staging) | HTTPS | Cloud link firewall | met | to validate |  |
| Orders API (Pre-production) | Scoring service (Pre-production) | HTTPS | Cloud link firewall | met | to validate |  |
| Orders API (Production) | Scoring service (Production) | HTTPS | Cloud link firewall | met | to validate |  |
| Orders API (Production) | Payment provider | HTTPS | Egress firewall | met | to validate |  |
| WAF (Staging) | Web app (Staging) | HTTPS | DMZ firewall | met | to validate |  |
| Orders API (Staging) | Orders database (Staging) | TLS | Data firewall | met | to validate |  |
| WAF (Pre-production) | Web app (Pre-production) | HTTPS | DMZ firewall | met | to validate |  |
| Orders API (Pre-production) | Orders database (Pre-production) | TLS | Data firewall | met | to validate |  |
| WAF (Production) | Web app (Production) | HTTPS | DMZ firewall | met | to validate |  |
| Orders API (Production) | Orders database (Production) | TLS | Data firewall | met | to validate |  |

## Firewall rules to validate

### Edge firewall

- Customer → WAF (Staging) (HTTPS)
- Customer → WAF (Pre-production) (HTTPS)
- Customer → WAF (Production) (HTTPS)

### DMZ firewall

- WAF (Staging) → Web app (Staging) (HTTPS)
- WAF (Pre-production) → Web app (Pre-production) (HTTPS)
- WAF (Production) → Web app (Production) (HTTPS)

### Data firewall

- Orders API (Staging) → Orders database (Staging) (TLS)
- Orders API (Pre-production) → Orders database (Pre-production) (TLS)
- Orders API (Production) → Orders database (Production) (TLS)

### Cloud link firewall

- Orders API (Staging) → Scoring service (Staging) (HTTPS)
- Orders API (Pre-production) → Scoring service (Pre-production) (HTTPS)
- Orders API (Production) → Scoring service (Production) (HTTPS)

### Egress firewall

- Orders API (Production) → Payment provider (HTTPS)

## To validate, by control

Nothing was left unverified by the checks that ran.
