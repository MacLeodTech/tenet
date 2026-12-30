<!--tenet-firewall-check design-->
# Order system landing zones: firewall check

**Compared with the draft design: it names no approval.**

Read from:

- deployed.csv: 12 rules

What these files hold is all this check knows. Object groups, NAT and routing are not worked out, and rule order only where the files give it.

## Listed rules

| Rule | From | To | Port | Result | Real rules | Not fully covered |
|---|---|---|---|---|---|---|
| edge:customer:shop-staging.waf:HTTPS | any (internet) | 10.10.1.0/27 | 443/tcp | in place | web-staging |  |
| edge:customer:shop-preprod.waf:HTTPS | any (internet) | 10.20.1.0/27 | 443/tcp | in place | web-preprod |  |
| edge:customer:shop-prod.waf:HTTPS | any (internet) | 10.30.1.0/27 | 443/tcp | in place | web-prod |  |
| cloudlink:shop-staging.api:fraud-staging.score:HTTPS | 10.10.2.5 | 10.110.1.4 | 443/tcp | in place | staging-score |  |
| cloudlink:shop-preprod.api:fraud-preprod.score:HTTPS | 10.20.2.5 | 10.120.1.4 | 443/tcp | in place | preprod-score |  |
| cloudlink:shop-prod.api:fraud-prod.score:HTTPS | 10.30.8.0/24 | 10.130.1.4 | 443/tcp | partly | prod-score | 10.30.8.64-10.30.8.255 -\> 10.130.1.4 443/tcp |
| egress:shop-prod.api:payments:HTTPS | 10.30.8.0/24 | api.payments.example.invalid | 443/tcp | not checked |  |  |
| inner:shop-staging.waf:shop-staging.web:HTTPS | 10.10.1.0/27 | 10.10.2.4 | 443/tcp | in place | staging-web |  |
| datafw:shop-staging.api:shop-staging.db:TLS | 10.10.2.5 | 10.10.3.4 | 5432/tcp | in place | staging-db |  |
| inner:shop-preprod.waf:shop-preprod.web:HTTPS | 10.20.1.0/27 | 10.20.2.4 | 443/tcp | missing |  |  |
| datafw:shop-preprod.api:shop-preprod.db:TLS | 10.20.2.5 | needed | 5432/tcp | cannot tell |  |  |
| inner:shop-prod.waf:shop-prod.web:HTTPS | 10.30.1.0/27 | 10.30.2.4 | 443/tcp | cannot tell | prod-web |  |
| datafw:shop-prod.api:shop-prod.db:TLS | 10.30.8.0/24 | 10.30.3.0/24 | 5432/tcp | in place | prod-db |  |

## Open beyond the list

| Firewall | Real rule | Source | Destination | Protocol | Port | Result |
|---|---|---|---|---|---|---|
| DMZ firewall | prod-web | waf-servers | 10.30.2.4 | tcp | 443 | cannot tell |
| Data firewall | prod-db | 10.30.0.0/16 | 10.30.3.0/24 | tcp | 5432 | wider than asked |
| Data firewall | old-ssh | 10.99.0.10 | 10.10.3.4 | tcp | 22 | not on the list |

These parts have no IP address in the address files, so a rule for one of them cannot be recognised: Payment provider, Orders database (Pre-production), Model store (Staging), Model store (Pre-production), Model store (Production). Add their IP addresses to the address file to have them checked.

No rules were given for: Egress firewall. Nothing is known of them.

Allow rules not recognised as this design's: 1.
