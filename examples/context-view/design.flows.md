<!-- tenet-flows design -->
# Bookshop orders: journeys

## A shopper buys a book

| Step | From | To | What happens | Protocol | Firewall | Result | Why |
|---|---|---|---|---|---|---|---|
| 1 | Shoppers | Web shop (Production) | Chooses a book and checks out | HTTPS | Edge firewall | to validate | SEC-ZONE-02, SEC-ZONE-03, SEC-ZONE-04 not asked for |
| 2 | Web shop (Production) | Order service (Production) | Sends the basket | HTTPS | none | to validate | SEC-ZONE-02, SEC-ZONE-03, SEC-ZONE-04 not asked for |
| 3 | Order service (Production) | Payment provider | Takes the payment | HTTPS | none | to validate | SEC-ZONE-02, SEC-ZONE-03, SEC-ZONE-04 not asked for |
| 4 | Payment provider | Order service (Production) | Says it is paid | HTTPS | none | to validate | SEC-ZONE-02, SEC-ZONE-03, SEC-ZONE-04 not asked for |
| 5 | Order service (Production) | Order data (Production) | Records the order | TLS | none | not checked |  |
| 6 | Order service (Production) | Courier tracking | Books the delivery | HTTPS | none | to validate | SEC-ZONE-02, SEC-ZONE-03, SEC-ZONE-04 not asked for |
| 7 | Order service (Production) | Web shop (Production) | Confirms the order | HTTPS | none | to validate | SEC-ZONE-02, SEC-ZONE-03, SEC-ZONE-04 not asked for |
| 8 | Web shop (Production) | Shoppers | Shows the receipt | HTTPS | Edge firewall | to validate | SEC-ZONE-02, SEC-ZONE-03, SEC-ZONE-04 not asked for |

## Testing against live data

| Step | From | To | What happens | Protocol | Firewall | Result | Why |
|---|---|---|---|---|---|---|---|
| 1 | Web shop (staging) | Order service (staging) | Looks up a test order | HTTPS | none | to validate | SEC-ZONE-02, SEC-ZONE-03, SEC-ZONE-04 not asked for |
| 2 | Order service (staging) | Order data (Production) | Reads the real orders | TLS | none | failed | SEC-ZONE-01 Non-production never reaches production \[orders-staging.api -\> orders-prod.db\] |

## Connections no journey explains

- Support staff → Web shop (Production) (HTTPS)
- Sign-in service → Web shop (Production) (HTTPS)
- Order service (Production) → Old warehouse (SFTP)
- Order service (Production) → New warehouse (HTTPS)
- Order service (Production) → Monitoring (Production) (HTTPS)
- Support staff → Service desk (HTTPS)
