# Tender Platform API — Complete Reference

Generated automatically. Base URL: `http://localhost:5000/api`

All authenticated endpoints require:
```
Authorization: Bearer <jwt_token>
```

---

## Authentication `/api/auth`

| Method | Path | Auth | Roles | Description |
|--------|------|------|-------|-------------|
| POST | `/register` | No | — | Self-register as a vendor |
| POST | `/login` | No | — | Login; returns JWT token |
| GET | `/me` | Yes | All | Current user profile + assigned offices |
| PATCH | `/me/password` | Yes | All | Change own password |
| POST | `/admin/create-user` | Yes | admin | Create any role account |

### POST `/register` body
```json
{ "name": "string", "email": "string", "password": "string (min 8)", "organisation": "string?", "country": "string?" }
```

### POST `/login` response
```json
{ "token": "jwt_string", "user": { "id": "uuid", "name": "string", "role": "string" } }
```

---

## Offices `/api/offices`

| Method | Path | Auth | Roles | Description |
|--------|------|------|-------|-------------|
| POST | `/` | Yes | admin | Create office or sub-office |
| GET | `/` | Yes | All | List all offices (flat, frontend builds tree) |
| GET | `/:officeId` | Yes | All | Single office + its sub-offices |
| PATCH | `/:officeId` | Yes | admin | Update office name/country |
| DELETE | `/:officeId` | Yes | admin | Delete office (blocked if active tenders) |
| POST | `/:officeId/staff` | Yes | admin | Bulk assign staff (body: `{ userIds: [uuid] }`) |
| GET | `/:officeId/staff` | Yes | All | List staff assigned to an office |
| DELETE | `/:officeId/staff/:userId` | Yes | admin | Remove staff from office |
| GET | `/users/unassigned` | Yes | admin | Staff not yet assigned to any office |

### POST `/` body
```json
{ "name": "string", "parent_id": "uuid? (omit for main office)", "country": "string?" }
```

---

## Tenders `/api/tenders`

| Method | Path | Auth | Roles | Description |
|--------|------|------|-------|-------------|
| POST | `/` | Yes | procurement, admin | Create tender (draft) |
| GET | `/public` | No | — | Published open tenders (vendor browsing) |
| GET | `/` | Yes | procurement, committee, hq_supply_chain, management, auditor, admin | All tenders (office-filtered for procurement) |
| GET | `/:id` | Yes | All | Single tender detail + documents + countdown |
| PATCH | `/:id` | Yes | procurement, admin | Update a draft tender |
| PATCH | `/:id/publish` | Yes | procurement, admin | Publish a draft tender |
| PATCH | `/:id/close` | Yes | procurement, admin | Manually close a published tender |
| PATCH | `/:id/cancel` | Yes | admin | Cancel a tender |
| POST | `/:id/documents` | Yes | procurement, admin | Upload documents (multipart, field: `documents`) |
| POST | `/:id/criteria` | Yes | procurement, admin | Add evaluation criterion (draft only) |
| GET | `/:id/criteria` | Yes | All | List evaluation criteria |
| DELETE | `/:id/criteria/:criterionId` | Yes | procurement, admin | Remove criterion (draft only) |
| POST | `/:id/clarifications` | Yes | vendor | Submit a clarification question |
| GET | `/:id/clarifications` | Yes | All | List clarifications (vendors: public/answered only) |
| PATCH | `/:id/clarifications/:cId/answer` | Yes | procurement, admin | Answer a clarification |

### POST `/` body
```json
{
  "title": "string",
  "description": "string",
  "category": "string?",
  "country": "string?",
  "office_id": "uuid?",
  "closing_at": "ISO 8601 datetime (future)"
}
```

### GET `/:id` response includes
```json
{
  "closing_at": "2025-12-01T17:00:00Z",
  "ms_until_closing": 1234567,
  "is_closed": false,
  "documents": [...]
}
```

---

## Bids `/api/bids`

| Method | Path | Auth | Roles | Description |
|--------|------|------|-------|-------------|
| POST | `/tender/:tenderId/submit` | Yes | vendor | Submit bid (multipart with declarations) |
| GET | `/tender/:tenderId` | Yes | procurement, committee, hq_supply_chain, management, auditor, admin | List bids (committee: blocked pre-close + requires COI) |
| GET | `/my` | Yes | vendor | Vendor's own bids |
| GET | `/:bidId` | Yes | All | Single bid detail |
| PATCH | `/:bidId/compliance` | Yes | procurement, admin | Mark compliant/non_compliant |
| PATCH | `/:bidId/shortlist` | Yes | procurement, admin | Shortlist a bid |
| PATCH | `/:bidId/award` | Yes | admin | Award bid (auto-rejects others, closes tender) |

### POST `/tender/:tenderId/submit` — multipart/form-data
| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `technical` | file | ✅ | Technical proposal (PDF/DOC/DOCX/ZIP, max 25MB) |
| `financial` | file | ✅ | Financial proposal (PDF/XLS/XLSX, max 25MB) |
| `tc_accepted` | boolean | ✅ | Must be `true` — T&C acceptance |
| `coi_declared` | boolean | ✅ | Must be `true` — COI declaration |

> Returns 400 with `field` pointer if either checkbox is missing or false.

---

## Evaluations `/api/evaluations`

| Method | Path | Auth | Roles | Description |
|--------|------|------|-------|-------------|
| POST | `/coi-declaration` | Yes | committee, admin | File COI declaration before accessing bids |
| GET | `/coi-declaration/:tenderId` | Yes | committee, admin | Check own COI status |
| GET | `/coi-declarations/:tenderId` | Yes | procurement, hq_supply_chain, admin, auditor | All COI declarations for a tender |
| POST | `/score/:bidId` | Yes | committee | Submit score (requires COI + tender closed) |
| GET | `/scores/:bidId` | Yes | procurement, committee, management, auditor, admin | All scores for a bid |
| GET | `/summary/:tenderId` | Yes | procurement, hq_supply_chain, management, auditor, admin | Ranked weighted score summary |
| GET | `/my-scores/:tenderId` | Yes | committee | Own scoring progress per bid/criterion |

### POST `/coi-declaration` body
```json
{
  "tender_id": "uuid",
  "no_conflict": true,
  "conflict_detail": "string (required if no_conflict is false)"
}
```

### POST `/score/:bidId` body
```json
{ "criterion_id": "uuid", "score": 0–max_score, "comments": "string?" }
```

---

## Dashboard & Reports `/api/dashboard`

| Method | Path | Auth | Roles | Description |
|--------|------|------|-------|-------------|
| GET | `/overview` | Yes | All | KPI cards (role-filtered) |
| GET | `/tenders/status` | Yes | procurement+ | Tender counts by status |
| GET | `/tenders/timeline` | Yes | All | Tenders closing in next N days (`?days=30`) |
| GET | `/tenders/by-office` | Yes | procurement+ | Tender counts by office/sub-office |
| GET | `/tenders/by-category` | Yes | procurement+ | Tender counts by category |
| GET | `/bids/by-tender` | Yes | procurement+ | Bid counts and status per tender |
| GET | `/evaluation/progress` | Yes | procurement+ | Evaluation completion % per tender |
| GET | `/vendors/activity` | Yes | hq_supply_chain, management, admin | Registration and submission trends |
| GET | `/audit` | Yes | auditor, admin, hq_supply_chain | Paginated audit log (`?page=1&limit=50`) |

### Reports
| Method | Path | Auth | Roles | Description |
|--------|------|------|-------|-------------|
| GET | `/reports/tender-summary/:tenderId` | Yes | procurement+ | Full tender summary |
| GET | `/reports/bid-register/:tenderId` | Yes | procurement+ | Bid register with compliance |
| GET | `/reports/evaluation/:tenderId` | Yes | procurement+ | Technical/financial scores |
| GET | `/reports/coi/:tenderId` | Yes | procurement, hq_supply_chain, admin, auditor | COI declaration register |
| GET | `/reports/audit-extract` | Yes | auditor, admin | Full audit evidence export |

---

## Config `/api/config`

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/documents` | No | Returns `termsAndConditionsUrl` and `coiPolicyUrl` for frontend hyperlinks |

---

## Role Capability Matrix

| Capability | vendor | procurement | committee | hq_supply_chain | management | auditor | admin |
|---|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| View published tenders | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Create/publish tenders | | ✅ (own office) | | | | | ✅ |
| Submit bids | ✅ | | | | | | |
| View bids (post-close) | | ✅ | ✅ + COI | ✅ | ✅ | ✅ | ✅ |
| Compliance review | | ✅ | | | | | ✅ |
| Score bids | | | ✅ + COI | | | | |
| View eval summary | | ✅ | | ✅ | ✅ | ✅ | ✅ |
| Manage offices | | | | | | | ✅ |
| Assign staff to offices | | | | | | | ✅ |
| Create staff accounts | | | | | | | ✅ |
| Dashboard / reports | own only | ✅ | | ✅ | ✅ | ✅ | ✅ |
| Audit log access | | | | ✅ | | ✅ | ✅ |
| Award bids | | | | | | | ✅ |

---

## Security Controls Summary

| Control | Implementation |
|---------|----------------|
| T&C acceptance (vendor) | `tc_accepted=true` required on bid submit; stored with timestamp |
| COI declaration (vendor) | `coi_declared=true` required on bid submit; stored with timestamp |
| COI declaration (committee) | `POST /evaluations/coi-declaration` must be filed before bid access or scoring |
| Bid sealing | Committee blocked from bids until `closing_at` has passed |
| Criteria lock | Criteria cannot be added/removed after tender is published |
| Office scoping | Procurement staff filtered to their assigned office hierarchy via recursive CTE |
| Audit trail | Every significant action logged with user, timestamp, IP, user-agent |
| Password security | bcrypt with cost factor 12 |
| Token expiry | JWT expires after 8 hours |
| Deactivated accounts | Live DB check on every authenticated request |
| Rate limiting | 300 requests per 15 minutes per IP |
| File uploads | Extension allowlist (PDF/DOC/DOCX/XLS/XLSX/ZIP), 25MB limit |
