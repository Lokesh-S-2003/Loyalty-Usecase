require('dotenv').config();
const express = require('express');
const axios   = require('axios');
const cors    = require('cors');
const path    = require('path');
const http    = require('http');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ─────────────────────────────────────────────
//  Salesforce Token Manager
//  Token lifetime is 12 hours (per your Salesforce org setting).
//  We refresh 10 minutes before expiry to be safe.
// ─────────────────────────────────────────────
const TOKEN_LIFETIME_MS  = 12 * 60 * 60 * 1000; // 12 hours in ms
const TOKEN_REFRESH_BUFFER = 10 * 60 * 1000;     // 10-minute buffer

let sfToken       = null;
let tokenExpiresAt = null;

async function getSalesforceToken() {
  if (sfToken && tokenExpiresAt && Date.now() < tokenExpiresAt - TOKEN_REFRESH_BUFFER) {
    return sfToken;
  }

  console.log('[SF Auth] Fetching new access token...');

  const params = new URLSearchParams();
  params.append('grant_type',    'client_credentials');
  params.append('client_id',     process.env.SF_CLIENT_ID);
  params.append('client_secret', process.env.SF_CLIENT_SECRET);

  const response = await axios.post(
    `https://${process.env.SF_HOSTNAME}/services/oauth2/token`,
    params,
    { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
  );

  sfToken = response.data.access_token;

  // Use expires_in from Salesforce if available; otherwise default to 12 hours
  const expiresIn = response.data.expires_in
    ? response.data.expires_in * 1000
    : TOKEN_LIFETIME_MS;

  tokenExpiresAt = Date.now() + expiresIn;
  console.log(`[SF Auth] Token obtained. Expires in ${Math.round(expiresIn / 3600000)} hour(s).`);
  return sfToken;
}

function clearToken(err) {
  if (err?.response?.status === 401) {
    sfToken = null;
    tokenExpiresAt = null;
    console.error('[SF Auth] 401 received — token cleared. Will refresh on next request.');
  }
}

// ─────────────────────────────────────────────
//  Helper: fetch existing member details by phone
//  Uses Loyalty Program Members API (membershipNumber = phone)
//  Returns { contactId, firstName, lastName, email, phone }
//  or null if not found.
// ─────────────────────────────────────────────
async function fetchExistingContactByPhone(token, rawPhone) {
  const cleanPhone = rawPhone.trim();
  const program    = encodeURIComponent(process.env.SF_LOYALTY_PROGRAM_NAME);
  const url        = `https://${process.env.SF_HOSTNAME}/services/data/${process.env.SF_API_VERSION}/loyalty-programs/${program}/members?membershipNumber=${encodeURIComponent(cleanPhone)}`;

  console.log('[SF Loyalty] Fetching existing member by phone:', cleanPhone);
  const res = await axios.get(url, { headers: { Authorization: `Bearer ${token}` } });

  const data    = res.data;
  const contact = data?.associatedContact;
  if (!data || !contact) return null;

  return {
    contactId:              contact.contactId               || null,
    firstName:              contact.firstName               || '',
    lastName:               contact.lastName                || '',
    email:                  contact.email                   || '',
    phone:                  cleanPhone,
    loyaltyProgramMemberId: data.loyaltyProgramMemberId     || null,
  };
}

// ─────────────────────────────────────────────
//  POST /api/enroll
//  - Tries to create a new Salesforce Contact.
//  - If Salesforce returns DUPLICATES_DETECTED, does NOT create a new record.
//    Instead, fetches the existing contact by phone number and returns
//    their saved details so the frontend can continue seamlessly.
// ─────────────────────────────────────────────
app.post('/api/enroll', async (req, res) => {
  const { firstName, lastName, email, phone } = req.body;

  if (!firstName || !lastName || !email || !phone) {
    return res.status(400).json({ success: false, message: 'firstName, lastName, email, and phone are required.' });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ success: false, message: 'Invalid email address.' });
  }

  let token;
  try { token = await getSalesforceToken(); }
  catch (err) { return res.status(500).json({ success: false, message: 'Authentication failed.' }); }

  // ── Try creating a new Contact ─────────────────────────
  try {
    const contactPayload = {
      FirstName:             firstName.trim(),
      LastName:              lastName.trim(),
      Email:                 email.trim().toLowerCase(),
      Phone:                 phone.trim(),
      Contact_ID__c:         phone.trim(),
      AccountId:             process.env.SF_ACCOUNT_ID,
      Enrollment_Channel__c: process.env.SF_ENROLLMENT_CHANNEL,
    };

    console.log('[SF Contact] Creating:', contactPayload);

    const sfRes = await axios.post(
      `https://${process.env.SF_HOSTNAME}/services/data/${process.env.SF_API_VERSION}/sobjects/Contact/`,
      contactPayload,
      { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }
    );

    console.log('[SF Contact] Created. ID:', sfRes.data.id);
    return res.status(201).json({
      success:    true,
      existing:   false,
      message:    'Enrollment successful! Welcome to LUXE.',
      contactId:  sfRes.data.id,
      // Echo back the submitted values so the frontend can store them
      firstName:  firstName.trim(),
      lastName:   lastName.trim(),
      email:      email.trim().toLowerCase(),
      phone:      phone.trim(),
    });

  } catch (err) {
    clearToken(err);
    const sfErr = err.response?.data;
    console.error('[SF Enroll Error]', JSON.stringify(sfErr) || err.message);

    // ── DUPLICATES_DETECTED: member already exists ─────
    const isDuplicate = Array.isArray(sfErr) &&
      sfErr.some(e => e.errorCode === 'DUPLICATES_DETECTED' || e.errorCode === 'DUPLICATE_VALUE');

    if (isDuplicate) {
      console.log('[SF Enroll] Duplicate detected — fetching existing contact for phone:', phone);

      try {
        const existing = await fetchExistingContactByPhone(token, phone);

        if (!existing) {
          // Duplicate confirmed but we couldn't look up — still let them through with submitted data
          console.warn('[SF Enroll] Could not find existing member via Loyalty API — using submitted data as fallback.');
          return res.status(200).json({
            success:   true,
            existing:  true,
            message:   'Welcome back to LUXE!',
            contactId: null,
            firstName: firstName.trim(),
            lastName:  lastName.trim(),
            email:     email.trim().toLowerCase(),
            phone:     phone.trim(),
          });
        }

        console.log('[SF Enroll] Existing contact found:', existing.contactId);
        return res.status(200).json({
          success:   true,
          existing:  true,
          message:   'Welcome back to LUXE!',
          ...existing,
        });

      } catch (lookupErr) {
        clearToken(lookupErr);
        console.error('[SF Enroll] Loyalty API lookup failed:', lookupErr.response?.data || lookupErr.message);
        // Fall back to submitted data rather than blocking the user
        return res.status(200).json({
          success:   true,
          existing:  true,
          message:   'Welcome back to LUXE!',
          contactId: null,
          firstName: firstName.trim(),
          lastName:  lastName.trim(),
          email:     email.trim().toLowerCase(),
          phone:     phone.trim(),
        });
      }
    }

    // ── Any other Salesforce error ─────────────────────
    return res.status(500).json({ success: false, message: 'Enrollment failed. Please try again later.' });
  }
});

// ─────────────────────────────────────────────
//  GET /api/member/:phone
//  Fetch loyaltyProgramMemberId by phone (membershipNumber)
// ─────────────────────────────────────────────
app.get('/api/member/:phone', async (req, res) => {
  const { phone } = req.params;
  try {
    const token   = await getSalesforceToken();
    const program = encodeURIComponent(process.env.SF_LOYALTY_PROGRAM_NAME);
    const url     = `https://${process.env.SF_HOSTNAME}/services/data/${process.env.SF_API_VERSION}/loyalty-programs/${program}/members?membershipNumber=${encodeURIComponent(phone)}`;

    console.log('[SF Member] Lookup:', url);
    const response = await axios.get(url, { headers: { Authorization: `Bearer ${token}` } });

    const memberId = response.data?.loyaltyProgramMemberId;
    if (!memberId) return res.status(404).json({ success: false, message: 'Loyalty member not found.' });

    console.log('[SF Member] Found:', memberId);
    return res.status(200).json({ success: true, loyaltyProgramMemberId: memberId });

  } catch (err) {
    clearToken(err);
    if (err.response?.status === 404) return res.status(404).json({ success: false, message: 'Loyalty member not found.' });
    console.error('[SF Member Error]', err.response?.data || err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch loyalty member.' });
  }
});

// ─────────────────────────────────────────────
//  POST /api/purchase
//  1. Fetch loyaltyProgramMemberId via phone number
//  2. Create one TransactionJournal per product in the order
//     (single product = 1 journal, 3 products = 3 journals)
// ─────────────────────────────────────────────
app.post('/api/purchase', async (req, res) => {
  /*
   * Expected body:
   * {
   *   phone: "9483198380",
   *   items: [
   *     { productId, partnerId, price, qty, name }
   *   ]
   * }
   */
  const { phone, items } = req.body;
  if (!phone || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ success: false, message: 'phone and a non-empty items array are required.' });
  }

  try {
    const token = await getSalesforceToken();

    // ── Step 1: Resolve loyalty member ID from phone ──────
    const program   = encodeURIComponent(process.env.SF_LOYALTY_PROGRAM_NAME);
    const memberUrl = `https://${process.env.SF_HOSTNAME}/services/data/${process.env.SF_API_VERSION}/loyalty-programs/${program}/members?membershipNumber=${encodeURIComponent(phone)}`;

    console.log('[SF Purchase] Fetching member for phone:', phone);

    let loyaltyProgramMemberId;
    try {
      const memberRes      = await axios.get(memberUrl, { headers: { Authorization: `Bearer ${token}` } });
      loyaltyProgramMemberId = memberRes.data?.loyaltyProgramMemberId;
    } catch (memberErr) {
      console.error('[SF Purchase] Member lookup failed:', memberErr.response?.data || memberErr.message);
      return res.status(404).json({
        success: false,
        message: 'No loyalty account found for this phone number. Please enroll first.',
      });
    }

    if (!loyaltyProgramMemberId) {
      return res.status(404).json({ success: false, message: 'Loyalty member not found.' });
    }
    console.log('[SF Purchase] MemberId resolved:', loyaltyProgramMemberId);

    // ── Step 2: Create one TransactionJournal per item ───
    const activityDate    = new Date().toISOString();
    const journalResults  = [];
    const journalErrors   = [];

    for (const item of items) {
      const journalPayload = {
        // ── Dynamic ──────────────────────────────────────
        MemberId:          loyaltyProgramMemberId,         // from member lookup above
        PartnerId:         item.partnerId,                  // per brand (_P map in frontend)
        ProductId:         item.productId,                  // per product
        TransactionAmount: item.price * (item.qty || 1),   // price × quantity
        ActivityDate:      activityDate,                    // current timestamp

        // ── Static (from .env) ───────────────────────────
        JournalTypeId:    process.env.SF_JOURNAL_TYPE_ID,
        JournalSubTypeId: process.env.SF_JOURNAL_SUB_TYPE_ID,
        LoyaltyProgramId: process.env.SF_LOYALTY_PROGRAM_ID,
        Status:           'Pending',
        Industry:         'Retail',
      };

      console.log(`[SF TxJournal] Creating for "${item.name || item.productId}":`, journalPayload);
      try {
        const tjRes = await axios.post(
          `https://${process.env.SF_HOSTNAME}/services/data/${process.env.SF_API_VERSION}/sobjects/TransactionJournal/`,
          journalPayload,
          { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }
        );
        console.log(`[SF TxJournal] Created. ID: ${tjRes.data.id}`);
        journalResults.push({ productId: item.productId, name: item.name, journalId: tjRes.data.id, success: true });
      } catch (tjErr) {
        console.error(`[SF TxJournal] Failed for "${item.name || item.productId}":`, tjErr.response?.data || tjErr.message);
        journalErrors.push({ productId: item.productId, name: item.name, error: tjErr.response?.data || tjErr.message });
      }
    }

    if (journalResults.length === 0) {
      return res.status(500).json({ success: false, message: 'All transaction journal creations failed.', errors: journalErrors });
    }

    return res.status(201).json({
      success: true,
      message: `${journalResults.length} transaction journal(s) created.`,
      loyaltyProgramMemberId,
      journals: journalResults,
      ...(journalErrors.length > 0 && { partialErrors: journalErrors }),
    });

  } catch (err) {
    clearToken(err);
    console.error('[SF Purchase Error]', err.response?.data || err.message);
    return res.status(500).json({ success: false, message: 'Purchase processing failed.' });
  }
});

// ─────────────────────────────────────────────
//  Fallback — serve frontend
// ─────────────────────────────────────────────
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// ─────────────────────────────────────────────
//  Start server — with automatic port fallback
//  Fixes: EADDRINUSE if port 3000 is already occupied
// ─────────────────────────────────────────────
const BASE_PORT = parseInt(process.env.PORT, 10) || 3000;

function startServer(port) {
  const server = http.createServer(app);

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.warn(`⚠️  Port ${port} is in use — trying port ${port + 1}...`);
      startServer(port + 1);
    } else {
      console.error('Server error:', err);
      process.exit(1);
    }
  });

  server.listen(port, async () => {
    console.log(`\n🚀  LUXE Backend running on http://localhost:${port}`);
    try {
      await getSalesforceToken();
      console.log('✅  Salesforce token ready (12-hour lifetime).\n');
    } catch (err) {
      console.error('⚠️  Could not pre-warm SF token:', err.message);
    }
  });
}

startServer(BASE_PORT);
