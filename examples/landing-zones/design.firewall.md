<!--tenet-firewall design-->
# Order system landing zones: firewall rules

**Draft: not approved.** The design names no approval, so nothing here is ready to request.

This is what the design needs. No firewall was read, so none of it is known to be in place.

### Edge firewall

| Rule | From | From address | To | To address | Protocol | Port | Status | Problems |
|---|---|---|---|---|---|---|---|---|
| edge:customer:shop-staging.waf:HTTPS | Customer | any (internet) | WAF (Staging) | 10.10.1.0/27 | HTTPS | 443/tcp | draft |  |
| edge:customer:shop-preprod.waf:HTTPS | Customer | any (internet) | WAF (Pre-production) | 10.20.1.0/27 | HTTPS | 443/tcp | draft |  |
| edge:customer:shop-prod.waf:HTTPS | Customer | any (internet) | WAF (Production) | 10.30.1.0/27 | HTTPS | 443/tcp | draft |  |

### Cloud link firewall

| Rule | From | From address | To | To address | Protocol | Port | Status | Problems |
|---|---|---|---|---|---|---|---|---|
| cloudlink:shop-staging.api:fraud-staging.score:HTTPS | Orders API (Staging) | 10.10.2.5 | Scoring service (Staging) | 10.110.1.4 | HTTPS | 443/tcp | draft |  |
| cloudlink:shop-preprod.api:fraud-preprod.score:HTTPS | Orders API (Pre-production) | 10.20.2.5 | Scoring service (Pre-production) | 10.120.1.4 | HTTPS | 443/tcp | draft |  |
| cloudlink:shop-prod.api:fraud-prod.score:HTTPS | Orders API (Production) | 10.30.8.0/24 (subnet) | Scoring service (Production) | 10.130.1.4 | HTTPS | 443/tcp | draft |  |

### Egress firewall

| Rule | From | From address | To | To address | Protocol | Port | Status | Problems |
|---|---|---|---|---|---|---|---|---|
| egress:shop-prod.api:payments:HTTPS | Orders API (Production) | 10.30.8.0/24 (subnet) | Payment provider | api.payments.example.invalid | HTTPS | 443/tcp | draft |  |

### DMZ firewall

| Rule | From | From address | To | To address | Protocol | Port | Status | Problems |
|---|---|---|---|---|---|---|---|---|
| inner:shop-staging.waf:shop-staging.web:HTTPS | WAF (Staging) | 10.10.1.0/27 | Web app (Staging) | 10.10.2.4 | HTTPS | 443/tcp | draft |  |
| inner:shop-preprod.waf:shop-preprod.web:HTTPS | WAF (Pre-production) | 10.20.1.0/27 | Web app (Pre-production) | 10.20.2.4 | HTTPS | 443/tcp | draft |  |
| inner:shop-prod.waf:shop-prod.web:HTTPS | WAF (Production) | 10.30.1.0/27 | Web app (Production) | 10.30.2.4 (code) | HTTPS | 443/tcp | draft |  |

### Data firewall

| Rule | From | From address | To | To address | Protocol | Port | Status | Problems |
|---|---|---|---|---|---|---|---|---|
| datafw:shop-staging.api:shop-staging.db:TLS | Orders API (Staging) | 10.10.2.5 | Orders database (Staging) | 10.10.3.4 | TLS | 5432/tcp | draft |  |
| datafw:shop-preprod.api:shop-preprod.db:TLS | Orders API (Pre-production) | 10.20.2.5 | Orders database (Pre-production) | address needed | TLS | 5432/tcp | draft |  |
| datafw:shop-prod.api:shop-prod.db:TLS | Orders API (Production) | 10.30.8.0/24 (subnet) | Orders database (Production) | 10.30.3.0/24 (subnet) | TLS | 5432/tcp | draft |  |

Designed connections that cross a border with no firewall: 1. No rule is made for them; the crossing list names them.
