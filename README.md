# LUXE Loyalty — Node.js Backend

Express server that connects the LUXE frontend to **Salesforce** via OAuth2 Client Credentials flow.

---

## Project Structure

```
luxe-backend/
├── server.js          ← Express server (main entry point)
├── package.json
├── .env               ← Salesforce credentials (do NOT commit to git)
└── public/
    └── index.html     ← LUXE frontend (modified to call /api/enroll)
```

---

## Quick Start

### 1. Install dependencies
```bash
npm install
```

### 2. Configure credentials (already set in .env)
```
SF_HOSTNAME=kasmo-1f.my.salesforce.com
SF_CLIENT_ID=<your_client_id>
SF_CLIENT_SECRET=<your_client_secret>
SF_ACCOUNT_ID=001f600000PpdH9AAJ
SF_ENROLLMENT_CHANNEL=Web
SF_API_VERSION=v64.0
PORT=3000
```

### 3. Start the server
```bash
# Production
npm start

# Development (auto-restart on file changes)
npm run dev
```

### 4. Open the website
Visit `http://localhost:3000` in your browser.

---

## How it Works

1. **Server startup** — `server.js` immediately fetches a Salesforce OAuth token using `client_credentials` grant and caches it.
2. **Token caching** — The token is reused for all requests. It auto-refreshes 5 minutes before expiry (or if a 401 is received).
3. **User fills the Account form** — Clicks the *Account* button in the nav, enters First Name, Last Name, Email, Phone, and clicks **Enroll Now**.
4. **Frontend calls `/api/enroll`** — POST with JSON body `{ firstName, lastName, email, phone }`.
5. **Backend creates a Salesforce Contact** — with the dynamic fields plus static `AccountId` and `Enrollment_Channel__c: "Web"`.
6. **Success/Error feedback** — Toast notification on success; inline error message on failure (including duplicate detection).

---

## API Reference

### `POST /api/enroll`

**Request Body (JSON)**
```json
{
  "firstName": "Kiran",
  "lastName": "KV",
  "email": "kiran@example.com",
  "phone": "9483198380"
}
```

**Success Response (201)**
```json
{
  "success": true,
  "message": "Enrollment successful! Welcome to LUXE.",
  "contactId": "003xxxxxxxxxxxx"
}
```

**Error Responses**
| Status | Reason |
|--------|--------|
| 400 | Missing or invalid fields |
| 409 | Email already enrolled (duplicate Contact) |
| 500 | Salesforce API error |

---

## Static Salesforce Fields
These are hardcoded in `.env` and never change:
- `AccountId` → `001f600000PpdH9AAJ`
- `Enrollment_Channel__c` → `Web`
