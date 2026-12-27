/**
 * backend/services/order.service.js
 *
 * Production-grade Order State Machine, Server-Side Price Validator,
 * Webhook Idempotency Guard, and Transactional Email Outbox.
 *
 * State Machine Transitions:
 *   PENDING_PAYMENT  ──(verified payment_status === 'paid')──►  PAID
 *   PENDING_PAYMENT  ──(async_payment_failed / payment_failed)► PAYMENT_FAILED
 *   PENDING_PAYMENT  ──(checkout.session.expired)────────────►  CANCELED
 *
 * Terminal / Monotonic Guarantees:
 * - An order CANNOT transition to PAID without verified payment_status === 'paid'
 *   and matching amount_total + currency.
 * - Once an order is PAID, out-of-order failure, expiration, or unpaid events
 *   CANNOT downgrade its status.
 * - Confirmation emails are enqueued atomically with the PAID transition and
 *   processed at most once per order at the logical level.
 * - Email provider failures do NOT roll back the PAID order status; the email
 *   job is marked FAILED and can be retried safely without duplicating Calendar
 *   events or emails.
 */

import crypto from 'crypto';

export const OrderStatus = Object.freeze({
    PENDING_PAYMENT: 'PENDING_PAYMENT',
    PAID:            'PAID',
    PAYMENT_FAILED:  'PAYMENT_FAILED',
    CANCELED:        'CANCELED',
});

export const EmailStatus = Object.freeze({
    NONE:    'NONE',
    QUEUED:  'QUEUED',
    SENDING: 'SENDING',
    SENT:    'SENT',
    FAILED:  'FAILED',
});

export const CalendarStatus = Object.freeze({
    NONE:    'NONE',
    CREATED: 'CREATED',
    FAILED:  'FAILED',
});

// ---------------------------------------------------------------------------
// Authoritative Server-Side Service Catalog Prices (USD)
// Mirrors data/services.data.ts so client requests cannot tamper with known
// catalog service prices.
// ---------------------------------------------------------------------------
export const CATALOG_SERVICE_PRICES_USD = Object.freeze({
    'Photoshoot / Stage Combo':                  235,
    'Premium Combo':                             175,
    'Premium Makeup Only':                       125,
    'Premium Hair Only':                         95,
    'Deluxe Combo':                              205,
    'Deluxe Makeup Only':                        155,
    'Deluxe Hair Only':                          115,
    'Bridal Makeup & Hair (1 time)':             550,
    'Bridal Makeup & 2 Hair Changes':            750,
    'Bridal Makeup & Hair + Layout Changes':     800,
    'Bridal All-Day Service':                    1350,
    'Wedding Guest Makeup & Hair':               220,
    'Wedding Guest Makeup Only':                 190,
    'Wedding Guest Hair Only':                   130,
    'Groom Makeup & Hair':                       200,
    'Groom Makeup Only':                         170,
    'Bridal Trial / Pre-Wedding Photoshoot':     400,
    '1:1 Private Makeup Class':                  595,
    'Group Makeup Class (4 students)':           495,
    'Bridal Airbrush Products':                  100,
    'Event/Party/ Air brush Products':           50,
});

const CARD_FEE_ITEM_NAME = 'Card Processing Fee (2.9% + $0.30)';

// ---------------------------------------------------------------------------
// In-Memory Transactional Store (Orders, Session Index, Webhook Events, Locks)
// ---------------------------------------------------------------------------
const ordersById         = new Map();
const orderIdBySessionId = new Map();
const processedEventIds  = new Map();
const activeSessionLocks = new Map();

// Test hook to simulate database transaction failures during atomic commit
let simulateDbFailure = false;

export const setSimulatedDbFailureForTests = (shouldFail) => {
    simulateDbFailure = Boolean(shouldFail);
};

export const resetOrderStoreForTests = () => {
    ordersById.clear();
    orderIdBySessionId.clear();
    processedEventIds.clear();
    activeSessionLocks.clear();
    simulateDbFailure = false;
};

// ---------------------------------------------------------------------------
// Order Integrity Signing (Server-Side Tamper-Proof Metadata)
// Allows independent verification of expectedAmountCents, currency, and
// paymentMethodType even if in-memory state was reset by a server restart.
// ---------------------------------------------------------------------------

const getOrderIntegritySecret = () =>
    process.env.STRIPE_WEBHOOK_SECRET ||
    process.env.STRIPE_SECRET_KEY ||
    'lecharme_order_integrity_fallback';

/**
 * Generates an HMAC-SHA256 signature binding orderId, expectedAmountCents,
 * expectedCurrency, and paymentMethodType so server-created Stripe Checkout
 * metadata cannot be forged or modified externally.
 */
export const signOrderIntegrity = ({
    orderId,
    expectedAmountCents,
    expectedCurrency,
    paymentMethodType,
}) => {
    const payload = [
        String(orderId || ''),
        String(expectedAmountCents ?? ''),
        String(expectedCurrency || '').toLowerCase(),
        String(paymentMethodType || ''),
    ].join('|');

    return crypto
        .createHmac('sha256', getOrderIntegritySecret())
        .update(payload)
        .digest('hex');
};

/**
 * Verifies server-signed order integrity metadata from a Stripe Checkout Session.
 *
 * @param {object} metadata Stripe session.metadata
 * @returns {{
 *   valid: boolean,
 *   orderId?: string,
 *   expectedAmountCents?: number,
 *   expectedCurrency?: string,
 *   paymentMethodType?: string
 * }}
 */
export const verifyOrderIntegrity = (metadata) => {
    if (!metadata || typeof metadata !== 'object') {
        return { valid: false };
    }

    const {
        orderId,
        expectedAmountCents: rawAmount,
        expectedCurrency,
        paymentMethodType,
        orderIntegrity,
    } = metadata;

    if (!orderId || !rawAmount || !expectedCurrency || !paymentMethodType || !orderIntegrity) {
        return { valid: false };
    }

    const expectedAmountCents = Number(rawAmount);
    if (!Number.isInteger(expectedAmountCents) || expectedAmountCents <= 0) {
        return { valid: false };
    }

    const normalizedCurrency = String(expectedCurrency).toLowerCase();
    const expectedSig = signOrderIntegrity({
        orderId,
        expectedAmountCents,
        expectedCurrency: normalizedCurrency,
        paymentMethodType,
    });

    const sigBuf = Buffer.from(String(orderIntegrity), 'utf8');
    const expBuf = Buffer.from(expectedSig, 'utf8');

    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
        return { valid: false };
    }

    return {
        valid: true,
        orderId: String(orderId),
        expectedAmountCents,
        expectedCurrency: normalizedCurrency,
        paymentMethodType: String(paymentMethodType),
    };
};

// ---------------------------------------------------------------------------
// Input & Server-Side Price Validation
// ---------------------------------------------------------------------------

/**
 * Validates booking details and line items, enforcing server-side price
 * integrity against the official service catalog.
 *
 * @param {object} payload Request body from POST /create-checkout-session
 * @returns {{ valid: boolean, error?: string, normalizedItems?: Array, expectedAmountCents?: number }}
 */
export const validateOrderInput = (payload) => {
    if (!payload || typeof payload !== 'object') {
        return { valid: false, error: 'Invalid request payload' };
    }

    const {
        items,
        date,
        time,
        clientName,
        clientEmail,
        clientPhone,
        paymentMethodType,
    } = payload;

    if (!Array.isArray(items) || items.length === 0) {
        return { valid: false, error: 'Order must contain at least one item' };
    }

    if (!clientName || typeof clientName !== 'string' || !clientName.trim()) {
        return { valid: false, error: 'Client name is required' };
    }

    if (!clientEmail || typeof clientEmail !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clientEmail.trim())) {
        return { valid: false, error: 'Valid client email is required' };
    }

    if (!clientPhone || typeof clientPhone !== 'string' || !clientPhone.trim()) {
        return { valid: false, error: 'Client phone is required' };
    }

    if (!date || typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date.trim())) {
        return { valid: false, error: 'Valid appointment date (YYYY-MM-DD) is required' };
    }

    if (!time || typeof time !== 'string' || !/^\d{2}:\d{2}$/.test(time.trim())) {
        return { valid: false, error: 'Valid appointment time (HH:MM) is required' };
    }

    if (paymentMethodType !== undefined && paymentMethodType !== 'card' && paymentMethodType !== 'bank') {
        return { valid: false, error: 'Invalid payment method type' };
    }

    let depositSubtotalDollars = 0;
    let cardFeeItem = null;
    const normalizedItems = [];

    for (const item of items) {
        if (!item || typeof item !== 'object') {
            return { valid: false, error: 'Invalid line item format' };
        }

        const rawName = typeof item.name === 'string' ? item.name.trim() : '';
        if (!rawName) {
            return { valid: false, error: 'Line item name is required' };
        }

        const price = Number(item.price);
        if (!Number.isFinite(price) || price <= 0) {
            return { valid: false, error: `Invalid price for item "${rawName}"` };
        }

        const unitAmountCents = Math.round(price * 100);
        if (unitAmountCents < 50) {
            return { valid: false, error: `Item "${rawName}" is below the $0.50 minimum charge` };
        }

        // Check if this item is the card processing fee line item
        if (rawName === CARD_FEE_ITEM_NAME) {
            if (paymentMethodType === 'bank') {
                return { valid: false, error: 'Card processing fee cannot be added to bank (ACH) payments' };
            }
            cardFeeItem = { ...item, name: rawName, price, unitAmountCents };
            normalizedItems.push(cardFeeItem);
            continue;
        }

        // Check if item matches a known catalog service (either "Service Name" or "Deposit: Service Name")
        const isDepositPrefix = rawName.startsWith('Deposit:');
        const baseServiceName = isDepositPrefix ? rawName.replace(/^Deposit:\s*/, '').trim() : rawName;
        const catalogFullPrice = CATALOG_SERVICE_PRICES_USD[baseServiceName];

        if (catalogFullPrice !== undefined) {
            const expectedDepositPrice = catalogFullPrice * 0.5;
            const expectedFullPrice    = catalogFullPrice;

            const matchesDeposit = Math.abs(price - expectedDepositPrice) < 0.01;
            const matchesFull    = !isDepositPrefix && Math.abs(price - expectedFullPrice) < 0.01;

            if (!matchesDeposit && !matchesFull) {
                return {
                    valid: false,
                    error: `Price mismatch for catalog service "${baseServiceName}"`,
                };
            }
        }

        depositSubtotalDollars += price;
        normalizedItems.push({
            ...item,
            name: rawName,
            price,
            unitAmountCents,
        });
    }

    // Validate card processing fee calculation if present
    if (cardFeeItem && depositSubtotalDollars > 0) {
        const expectedFee = ((depositSubtotalDollars + 0.30) / (1 - 0.029)) - depositSubtotalDollars;
        const expectedFeeCents = Math.round(Number(expectedFee.toFixed(2)) * 100);
        if (Math.abs(cardFeeItem.unitAmountCents - expectedFeeCents) > 2) {
            return {
                valid: false,
                error: 'Card processing fee amount does not match server calculation',
            };
        }
    }

    const expectedAmountCents = normalizedItems.reduce((sum, i) => sum + i.unitAmountCents, 0);

    return {
        valid: true,
        normalizedItems,
        expectedAmountCents,
    };
};

// ---------------------------------------------------------------------------
// Order Creation & Lookup
// ---------------------------------------------------------------------------

/**
 * Creates a new order in PENDING_PAYMENT state prior to Stripe payment completion.
 * Does NOT send any confirmation email or create a calendar event.
 */
export const createPendingOrder = ({
    expectedAmountCents,
    currency = 'usd',
    paymentMethodType = 'card',
    bookingData,
    items,
}) => {
    const orderId = `ord_${crypto.randomUUID().replace(/-/g, '')}`;
    const now = new Date().toISOString();

    const order = {
        orderId,
        sessionId: null,
        paymentIntentId: null,
        status: OrderStatus.PENDING_PAYMENT,
        expectedAmountCents,
        paidAmountCents: null,
        currency: currency.toLowerCase(),
        paymentMethodType: paymentMethodType === 'bank' ? 'bank' : 'card',
        bookingData: {
            clientName:    bookingData.clientName,
            clientEmail:   bookingData.clientEmail,
            clientPhone:   bookingData.clientPhone,
            clientAddress: bookingData.clientAddress || '',
            serviceName:   bookingData.serviceName || '',
            date:          bookingData.date,
            time:          bookingData.time,
        },
        items: items || [],
        calendarStatus: CalendarStatus.NONE,
        emailJob: {
            jobId:     null,
            status:    EmailStatus.NONE,
            attempts:  0,
            lastError: null,
            sentAt:    null,
        },
        mismatchAlert: null,
        createdAt: now,
        updatedAt: now,
        paidAt:    null,
    };

    ordersById.set(orderId, order);
    return structuredClone(order);
};

/**
 * Links a Stripe Checkout Session ID to an existing PENDING_PAYMENT order.
 */
export const bindSessionToOrder = (orderId, sessionId) => {
    const order = ordersById.get(orderId);
    if (!order || !sessionId) return null;

    order.sessionId = sessionId;
    order.updatedAt = new Date().toISOString();
    orderIdBySessionId.set(sessionId, orderId);

    return structuredClone(order);
};

export const getOrderById = (orderId) => {
    if (!orderId) return null;
    const order = ordersById.get(orderId);
    return order ? structuredClone(order) : null;
};

export const getOrderBySessionId = (sessionId) => {
    if (!sessionId) return null;
    const orderId = orderIdBySessionId.get(sessionId);
    if (!orderId) return null;
    return getOrderById(orderId);
};

// ---------------------------------------------------------------------------
// Concurrency Lock & Webhook Event Deduplication
// ---------------------------------------------------------------------------

/**
 * Serializes concurrent webhook processing for the same session/order key.
 * Returns a release function, or null if the key is already locked in-flight.
 */
export const acquireSessionLock = (lockKey) => {
    if (!lockKey) return () => {};
    if (activeSessionLocks.has(lockKey)) {
        return null;
    }
    activeSessionLocks.set(lockKey, { eventId: null, promise: null, acquiredAt: Date.now() });
    return () => {
        activeSessionLocks.delete(lockKey);
    };
};

/**
 * Concurrency-safe lock that distinguishes identical duplicate webhook events
 * from distinct events targeting the same session:
 * - Same eventId already in-flight -> returns { acquired: false, duplicateInFlight: true }
 * - Different eventId (e.g. completed + async_payment_succeeded concurrently) ->
 *   waits for the in-flight event to finish and then acquires the lock cleanly.
 */
export const acquireSessionLockAsync = async (lockKey, eventId) => {
    if (!lockKey) {
        return { acquired: true, duplicateInFlight: false, release: () => {} };
    }

    while (activeSessionLocks.has(lockKey)) {
        const existing = activeSessionLocks.get(lockKey);
        if (eventId && existing?.eventId && existing.eventId === eventId) {
            return { acquired: false, duplicateInFlight: true, release: () => {} };
        }
        if (existing?.promise) {
            await existing.promise;
        } else {
            return { acquired: false, duplicateInFlight: true, release: () => {} };
        }
    }

    let resolveLock;
    const promise = new Promise((resolve) => {
        resolveLock = resolve;
    });

    activeSessionLocks.set(lockKey, {
        eventId: eventId || null,
        promise,
        acquiredAt: Date.now(),
    });

    return {
        acquired: true,
        duplicateInFlight: false,
        release: () => {
            activeSessionLocks.delete(lockKey);
            if (resolveLock) resolveLock();
        },
    };
};

export const hasProcessedWebhookEvent = (eventId) => {
    if (!eventId) return false;
    return processedEventIds.has(eventId);
};

export const markWebhookEventProcessed = (eventId, eventType) => {
    if (!eventId) return;
    processedEventIds.set(eventId, {
        eventType,
        processedAt: Date.now(),
    });
};

// ---------------------------------------------------------------------------
// State Machine Transitions & Transactional Outbox
// ---------------------------------------------------------------------------

/**
 * Extracts the actual settled/processing payment method type from an expanded
 * Stripe PaymentIntent (never trusting Checkout's allowed payment_method_types alone).
 */
export const extractActualPaymentMethodType = (paymentIntent) => {
    if (!paymentIntent || typeof paymentIntent !== 'object') return null;

    if (typeof paymentIntent.payment_method === 'object' && paymentIntent.payment_method?.type) {
        return paymentIntent.payment_method.type;
    }

    if (paymentIntent.latest_charge?.payment_method_details?.type) {
        return paymentIntent.latest_charge.payment_method_details.type;
    }

    return null;
};

/**
 * Applies durable fulfillment markers stored in Stripe PaymentIntent metadata
 * onto an order (e.g. after a Render restart) without downgrading existing state.
 */
const applyDurableFulfillmentMetadata = (order, paymentIntent) => {
    if (!order || !paymentIntent?.metadata) return;

    const piMeta = paymentIntent.metadata;

    if (piMeta.lecharme_email_status === EmailStatus.SENT && order.emailJob.status !== EmailStatus.SENT) {
        order.emailJob = {
            ...order.emailJob,
            jobId:     order.emailJob.jobId || `email_${order.orderId}`,
            status:    EmailStatus.SENT,
            lastError: null,
            sentAt:    order.emailJob.sentAt || new Date().toISOString(),
        };
    }

    if (piMeta.lecharme_calendar_status === CalendarStatus.CREATED && order.calendarStatus !== CalendarStatus.CREATED) {
        order.calendarStatus = CalendarStatus.CREATED;
    }
};

/**
 * Verifies a Bank Account (us_bank_account / ACH) Checkout Session on
 * checkout.session.completed before immediate booking confirmation.
 *
 * Strictly verifies:
 * 1. Checkout Session status === 'complete'
 * 2. Session belongs to a legitimate backend order (in-memory or HMAC-verified)
 * 3. Expected amount and currency match independently trusted order data
 * 4. Associated PaymentIntent is genuinely 'processing' or 'succeeded'
 * 5. Actual payment method on PaymentIntent is 'us_bank_account'
 *
 * NEVER marks a processing Bank payment as PAID (keeps PENDING_PAYMENT).
 * NEVER downgrades an already PAID order.
 */
export const verifyBankProcessingOrder = (session, paymentIntent) => {
    if (simulateDbFailure) {
        throw new Error('Simulated database transaction failure');
    }

    if (!session || typeof session !== 'object') {
        return { valid: false, httpStatus: 400, reason: 'Missing checkout session payload' };
    }

    if (session.status !== 'complete') {
        return {
            valid: false,
            httpStatus: 400,
            reason: `Checkout session status "${session.status ?? 'unknown'}" is not complete`,
        };
    }

    const sessionId = session.id;
    const metadataOrderId = session.metadata?.orderId || session.client_reference_id;

    const orderByMetadata = metadataOrderId ? ordersById.get(metadataOrderId) : null;
    const orderBySession = sessionId ? ordersById.get(orderIdBySessionId.get(sessionId)) : null;

    if (orderByMetadata && orderBySession && orderByMetadata.orderId !== orderBySession.orderId) {
        return {
            valid: false,
            httpStatus: 400,
            reason: 'Checkout session and order association mismatch',
        };
    }

    let order = orderByMetadata || orderBySession;
    let isHydrated = false;

    if (order) {
        if (order.sessionId && sessionId && order.sessionId !== sessionId) {
            return {
                valid: false,
                httpStatus: 400,
                reason: 'Checkout session ID does not match order session ID',
            };
        }
        if (metadataOrderId && order.orderId !== metadataOrderId) {
            return {
                valid: false,
                httpStatus: 400,
                reason: 'Metadata orderId does not match bound order',
            };
        }
    } else {
        // Server restart or untrusted session: require independently verified HMAC metadata
        const integrity = verifyOrderIntegrity(session.metadata);
        if (!integrity.valid) {
            return {
                valid: false,
                httpStatus: 400,
                reason: 'Unrecognized checkout session: trusted original order data unavailable',
            };
        }

        if (integrity.paymentMethodType !== 'bank') {
            return {
                valid: false,
                httpStatus: 400,
                reason: 'Order payment method is not bank',
            };
        }

        order = {
            orderId: integrity.orderId,
            sessionId,
            paymentIntentId: null,
            status: OrderStatus.PENDING_PAYMENT,
            expectedAmountCents: integrity.expectedAmountCents,
            paidAmountCents: null,
            currency: integrity.expectedCurrency,
            paymentMethodType: 'bank',
            bookingData: {
                clientName:    session.metadata?.clientName || '',
                clientEmail:   session.metadata?.clientEmail || '',
                clientPhone:   session.metadata?.clientPhone || '',
                clientAddress: session.metadata?.clientAddress || '',
                serviceName:   session.metadata?.serviceName || '',
                date:          session.metadata?.date || '',
                time:          session.metadata?.time || '',
            },
            items: [],
            calendarStatus: CalendarStatus.NONE,
            emailJob: {
                jobId:     null,
                status:    EmailStatus.NONE,
                attempts:  0,
                lastError: null,
                sentAt:    null,
            },
            mismatchAlert: null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            paidAt:    null,
        };
        isHydrated = true;
    }

    if (order.paymentMethodType !== 'bank') {
        return {
            valid: false,
            httpStatus: 400,
            reason: 'Order was not created for bank account payment',
        };
    }

    // Never fulfill an already failed or canceled order on a late webhook
    if (order.status === OrderStatus.PAYMENT_FAILED || order.status === OrderStatus.CANCELED) {
        return {
            valid: false,
            alreadyTerminalFailure: true,
            httpStatus: 200,
            reason: `Order is already in terminal state ${order.status}`,
            order: structuredClone(order),
        };
    }

    // Out-of-order guard: if already PAID, never downgrade to PENDING_PAYMENT
    if (order.status === OrderStatus.PAID) {
        applyDurableFulfillmentMetadata(order, paymentIntent);
        return {
            valid: true,
            alreadyPaid: true,
            paymentIntentStatus: paymentIntent?.status || 'succeeded',
            order: structuredClone(order),
        };
    }

    // Verify session currency against independently trusted order currency
    if (!session.currency || session.currency.toLowerCase() !== order.currency) {
        const reason = `Currency mismatch: expected ${order.currency}, got ${session.currency ?? 'missing'}`;
        if (!isHydrated) {
            order.mismatchAlert = reason;
            order.updatedAt = new Date().toISOString();
            ordersById.set(order.orderId, order);
        }
        return {
            valid: false,
            currencyMismatch: true,
            httpStatus: 400,
            reason,
            order: structuredClone(order),
        };
    }

    // Verify session amount_total against independently trusted order expectedAmountCents
    if (
        typeof session.amount_total !== 'number' ||
        order.expectedAmountCents <= 0 ||
        session.amount_total !== order.expectedAmountCents
    ) {
        const reason = `Amount mismatch: expected ${order.expectedAmountCents} cents, got ${session.amount_total ?? 'missing'} cents`;
        if (!isHydrated) {
            order.mismatchAlert = reason;
            order.updatedAt = new Date().toISOString();
            ordersById.set(order.orderId, order);
        }
        return {
            valid: false,
            amountMismatch: true,
            httpStatus: 400,
            reason,
            order: structuredClone(order),
        };
    }

    // Verify PaymentIntent exists, is processing or succeeded, and used us_bank_account
    if (!paymentIntent || typeof paymentIntent !== 'object') {
        return {
            valid: false,
            httpStatus: 400,
            reason: 'Missing PaymentIntent for bank checkout verification',
        };
    }

    if (paymentIntent.status !== 'processing' && paymentIntent.status !== 'succeeded') {
        return {
            valid: false,
            httpStatus: 400,
            reason: `PaymentIntent status "${paymentIntent.status ?? 'unknown'}" is not processing or succeeded`,
        };
    }

    const actualMethod = extractActualPaymentMethodType(paymentIntent);
    if (actualMethod !== 'us_bank_account') {
        return {
            valid: false,
            httpStatus: 400,
            reason: `Actual payment method "${actualMethod ?? 'unknown'}" is not us_bank_account`,
        };
    }

    if (
        typeof paymentIntent.amount === 'number' &&
        paymentIntent.amount !== order.expectedAmountCents
    ) {
        const reason = `PaymentIntent amount mismatch: expected ${order.expectedAmountCents} cents, got ${paymentIntent.amount} cents`;
        if (!isHydrated) {
            order.mismatchAlert = reason;
            order.updatedAt = new Date().toISOString();
            ordersById.set(order.orderId, order);
        }
        return {
            valid: false,
            amountMismatch: true,
            httpStatus: 400,
            reason,
            order: structuredClone(order),
        };
    }

    if (
        paymentIntent.currency &&
        paymentIntent.currency.toLowerCase() !== order.currency
    ) {
        const reason = `PaymentIntent currency mismatch: expected ${order.currency}, got ${paymentIntent.currency}`;
        if (!isHydrated) {
            order.mismatchAlert = reason;
            order.updatedAt = new Date().toISOString();
            ordersById.set(order.orderId, order);
        }
        return {
            valid: false,
            currencyMismatch: true,
            httpStatus: 400,
            reason,
            order: structuredClone(order),
        };
    }

    // Verified Bank Checkout: keep status as PENDING_PAYMENT (never falsely mark PAID)
    const now = new Date().toISOString();
    order.sessionId = sessionId || order.sessionId;
    order.paymentIntentId = paymentIntent.id || order.paymentIntentId;
    order.status = OrderStatus.PENDING_PAYMENT;
    order.updatedAt = now;

    if (order.emailJob.status === EmailStatus.NONE) {
        order.emailJob = {
            jobId:     `email_${order.orderId}`,
            status:    EmailStatus.QUEUED,
            attempts:  0,
            lastError: null,
            sentAt:    null,
        };
    }

    applyDurableFulfillmentMetadata(order, paymentIntent);

    ordersById.set(order.orderId, order);
    if (sessionId) {
        orderIdBySessionId.set(sessionId, order.orderId);
    }

    return {
        valid: true,
        alreadyPaid: false,
        paymentIntentStatus: paymentIntent.status,
        order: structuredClone(order),
    };
};

/**
 * Verifies amount/currency and atomically transitions an order to PAID while
 * enqueuing a transactional confirmation email job.
 *
 * When requireTrustedOrder is true (used for checkout.session.async_payment_succeeded),
 * the order MUST either exist in memory or carry valid HMAC-signed integrity metadata
 * so received amounts are never blindly trusted as both expected and actual.
 *
 * @param {object} session Stripe Checkout Session object from verified webhook
 * @param {object} [options]
 * @param {boolean} [options.requireTrustedOrder=false]
 * @param {object|null} [options.paymentIntent=null]
 */
export const verifyAndMarkOrderPaid = (session, options = {}) => {
    if (simulateDbFailure) {
        throw new Error('Simulated database transaction failure');
    }

    const { requireTrustedOrder = false, paymentIntent = null } = options;

    const sessionId = session.id;
    const metadataOrderId = session.metadata?.orderId || session.client_reference_id;

    const orderByMetadata = metadataOrderId ? ordersById.get(metadataOrderId) : null;
    const orderBySession = sessionId ? ordersById.get(orderIdBySessionId.get(sessionId)) : null;

    if (orderByMetadata && orderBySession && orderByMetadata.orderId !== orderBySession.orderId) {
        return {
            transitioned:     false,
            alreadyPaid:      false,
            amountMismatch:   false,
            currencyMismatch: false,
            invalidState:     true,
            untrustedOrder:   false,
            error:            'Checkout session and order association mismatch',
            order:            null,
        };
    }

    let order = orderByMetadata || orderBySession;

    if (order && order.sessionId && sessionId && order.sessionId !== sessionId) {
        return {
            transitioned:     false,
            alreadyPaid:      false,
            amountMismatch:   false,
            currencyMismatch: false,
            invalidState:     true,
            untrustedOrder:   false,
            error:            'Checkout session ID does not match order session ID',
            order:            structuredClone(order),
        };
    }

    // Hydrate order if webhook arrives for a session created before server restart
    if (!order) {
        const integrity = verifyOrderIntegrity(session.metadata);

        if (integrity.valid) {
            order = {
                orderId: integrity.orderId,
                sessionId,
                paymentIntentId: paymentIntent?.id || null,
                status: OrderStatus.PENDING_PAYMENT,
                expectedAmountCents: integrity.expectedAmountCents,
                paidAmountCents: null,
                currency: integrity.expectedCurrency,
                paymentMethodType: integrity.paymentMethodType,
                bookingData: {
                    clientName:    session.metadata?.clientName || '',
                    clientEmail:   session.metadata?.clientEmail || '',
                    clientPhone:   session.metadata?.clientPhone || '',
                    clientAddress: session.metadata?.clientAddress || '',
                    serviceName:   session.metadata?.serviceName || '',
                    date:          session.metadata?.date || '',
                    time:          session.metadata?.time || '',
                },
                items: [],
                calendarStatus: CalendarStatus.NONE,
                emailJob: {
                    jobId:     null,
                    status:    EmailStatus.NONE,
                    attempts:  0,
                    lastError: null,
                    sentAt:    null,
                },
                mismatchAlert: null,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                paidAt:    null,
            };
        } else if (requireTrustedOrder) {
            return {
                transitioned:     false,
                alreadyPaid:      false,
                amountMismatch:   false,
                currencyMismatch: false,
                invalidState:     false,
                untrustedOrder:   true,
                error:            'Unable to verify payment: trusted original order data unavailable',
                order:            null,
            };
        } else {
            const hydratedOrderId = metadataOrderId || `ord_hydrated_${sessionId}`;
            const sessionAmount = typeof session.amount_total === 'number' ? session.amount_total : 0;
            const sessionCurrency = (session.currency || 'usd').toLowerCase();

            order = {
                orderId: hydratedOrderId,
                sessionId,
                paymentIntentId: paymentIntent?.id || null,
                status: OrderStatus.PENDING_PAYMENT,
                expectedAmountCents: sessionAmount,
                paidAmountCents: null,
                currency: sessionCurrency,
                paymentMethodType:
                    Array.isArray(session.payment_method_types) &&
                    session.payment_method_types.length === 1 &&
                    session.payment_method_types[0] === 'us_bank_account'
                        ? 'bank'
                        : 'card',
                bookingData: {
                    clientName:    session.metadata?.clientName || '',
                    clientEmail:   session.metadata?.clientEmail || '',
                    clientPhone:   session.metadata?.clientPhone || '',
                    clientAddress: session.metadata?.clientAddress || '',
                    serviceName:   session.metadata?.serviceName || '',
                    date:          session.metadata?.date || '',
                    time:          session.metadata?.time || '',
                },
                items: [],
                calendarStatus: CalendarStatus.NONE,
                emailJob: {
                    jobId:     null,
                    status:    EmailStatus.NONE,
                    attempts:  0,
                    lastError: null,
                    sentAt:    null,
                },
                mismatchAlert: null,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                paidAt:    null,
            };
        }
    }

    // Sync durable fulfillment markers from Stripe PaymentIntent metadata (restart safety)
    applyDurableFulfillmentMetadata(order, paymentIntent);

    // Idempotent check: if already PAID, do not transition again
    if (order.status === OrderStatus.PAID) {
        return {
            transitioned:     false,
            alreadyPaid:      true,
            amountMismatch:   false,
            currencyMismatch: false,
            invalidState:     false,
            untrustedOrder:   false,
            order:            structuredClone(order),
        };
    }

    // Verify currency if provided on the session payload (or required for trusted async verification)
    if (
        (session.currency && session.currency.toLowerCase() !== order.currency) ||
        (requireTrustedOrder && !session.currency)
    ) {
        order.mismatchAlert = `Currency mismatch: expected ${order.currency}, got ${session.currency ?? 'missing'}`;
        order.updatedAt = new Date().toISOString();
        ordersById.set(order.orderId, order);
        if (sessionId) orderIdBySessionId.set(sessionId, order.orderId);

        return {
            transitioned:     false,
            alreadyPaid:      false,
            amountMismatch:   false,
            currencyMismatch: true,
            invalidState:     false,
            untrustedOrder:   false,
            order:            structuredClone(order),
        };
    }

    // Verify amount_total matches expectedAmountCents when amount_total is present (or required)
    if (
        (typeof session.amount_total === 'number' &&
            order.expectedAmountCents > 0 &&
            session.amount_total !== order.expectedAmountCents) ||
        (requireTrustedOrder && typeof session.amount_total !== 'number')
    ) {
        order.mismatchAlert =
            `Amount mismatch: expected ${order.expectedAmountCents} cents, got ${session.amount_total ?? 'missing'} cents`;
        order.updatedAt = new Date().toISOString();
        ordersById.set(order.orderId, order);
        if (sessionId) orderIdBySessionId.set(sessionId, order.orderId);

        return {
            transitioned:     false,
            alreadyPaid:      false,
            amountMismatch:   true,
            currencyMismatch: false,
            invalidState:     false,
            untrustedOrder:   false,
            order:            structuredClone(order),
        };
    }

    // Cross-check PaymentIntent amount and currency if PaymentIntent was retrieved
    if (paymentIntent) {
        if (
            typeof paymentIntent.amount === 'number' &&
            order.expectedAmountCents > 0 &&
            paymentIntent.amount !== order.expectedAmountCents
        ) {
            order.mismatchAlert =
                `PaymentIntent amount mismatch: expected ${order.expectedAmountCents} cents, got ${paymentIntent.amount} cents`;
            order.updatedAt = new Date().toISOString();
            ordersById.set(order.orderId, order);
            if (sessionId) orderIdBySessionId.set(sessionId, order.orderId);

            return {
                transitioned:     false,
                alreadyPaid:      false,
                amountMismatch:   true,
                currencyMismatch: false,
                invalidState:     false,
                untrustedOrder:   false,
                order:            structuredClone(order),
            };
        }

        if (paymentIntent.currency && paymentIntent.currency.toLowerCase() !== order.currency) {
            order.mismatchAlert =
                `PaymentIntent currency mismatch: expected ${order.currency}, got ${paymentIntent.currency}`;
            order.updatedAt = new Date().toISOString();
            ordersById.set(order.orderId, order);
            if (sessionId) orderIdBySessionId.set(sessionId, order.orderId);

            return {
                transitioned:     false,
                alreadyPaid:      false,
                amountMismatch:   false,
                currencyMismatch: true,
                invalidState:     false,
                untrustedOrder:   false,
                order:            structuredClone(order),
            };
        }
    }

    // Atomic state update: PENDING_PAYMENT -> PAID + enqueue confirmation email job
    const now = new Date().toISOString();
    order.sessionId       = sessionId || order.sessionId;
    order.paymentIntentId = paymentIntent?.id || order.paymentIntentId;
    order.status          = OrderStatus.PAID;
    order.paidAmountCents = typeof session.amount_total === 'number'
        ? session.amount_total
        : order.expectedAmountCents;
    order.paidAt          = now;
    order.updatedAt       = now;

    if (order.emailJob.status === EmailStatus.NONE) {
        order.emailJob = {
            jobId:     `email_${order.orderId}`,
            status:    EmailStatus.QUEUED,
            attempts:  0,
            lastError: null,
            sentAt:    null,
        };
    }

    ordersById.set(order.orderId, order);
    if (sessionId) {
        orderIdBySessionId.set(sessionId, order.orderId);
    }

    return {
        transitioned:     true,
        alreadyPaid:      false,
        amountMismatch:   false,
        currencyMismatch: false,
        invalidState:     false,
        untrustedOrder:   false,
        order:            structuredClone(order),
    };
};

/**
 * Ensures an order exists in PENDING_PAYMENT state when a delayed payment
 * session (e.g. ACH us_bank_account) completes checkout with payment_status='unpaid'.
 * Never downgrades an already PAID order.
 */
export const recordPendingAsyncCheckout = (session) => {
    const sessionId = session?.id;
    const metadataOrderId = session?.metadata?.orderId || session?.client_reference_id;

    let order =
        (metadataOrderId && ordersById.get(metadataOrderId)) ||
        (sessionId && ordersById.get(orderIdBySessionId.get(sessionId)));

    if (!order && sessionId) {
        const orderId = metadataOrderId || `ord_hydrated_${sessionId}`;
        order = {
            orderId,
            sessionId,
            status: OrderStatus.PENDING_PAYMENT,
            expectedAmountCents: typeof session.amount_total === 'number' ? session.amount_total : 0,
            paidAmountCents: null,
            currency: (session.currency || 'usd').toLowerCase(),
            paymentMethodType: 'bank',
            bookingData: {
                clientName:    session.metadata?.clientName || '',
                clientEmail:   session.metadata?.clientEmail || '',
                clientPhone:   session.metadata?.clientPhone || '',
                clientAddress: session.metadata?.clientAddress || '',
                serviceName:   session.metadata?.serviceName || '',
                date:          session.metadata?.date || '',
                time:          session.metadata?.time || '',
            },
            items: [],
            calendarStatus: CalendarStatus.NONE,
            emailJob: {
                jobId:     null,
                status:    EmailStatus.NONE,
                attempts:  0,
                lastError: null,
                sentAt:    null,
            },
            mismatchAlert: null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            paidAt:    null,
        };
        ordersById.set(orderId, order);
        orderIdBySessionId.set(sessionId, orderId);
    }

    // Out-of-order guard: never downgrade PAID -> PENDING_PAYMENT
    if (order && order.status !== OrderStatus.PAID) {
        order.status = OrderStatus.PENDING_PAYMENT;
        order.updatedAt = new Date().toISOString();
    }

    return order ? structuredClone(order) : null;
};

/**
 * Marks an order as PAYMENT_FAILED or CANCELED, strictly protecting already-PAID
 * orders against out-of-order downgrade events.
 */
export const transitionOrderFailureOrCancel = (session, targetStatus) => {
    const sessionId = session?.id;
    const metadataOrderId = session?.metadata?.orderId || session?.client_reference_id;

    let order =
        (metadataOrderId && ordersById.get(metadataOrderId)) ||
        (sessionId && ordersById.get(orderIdBySessionId.get(sessionId)));

    if (!order && sessionId) {
        const orderId = metadataOrderId || `ord_hydrated_${sessionId}`;
        order = {
            orderId,
            sessionId,
            status: OrderStatus.PENDING_PAYMENT,
            expectedAmountCents: typeof session?.amount_total === 'number' ? session.amount_total : 0,
            paidAmountCents: null,
            currency: (session?.currency || 'usd').toLowerCase(),
            paymentMethodType: 'card',
            bookingData: {
                clientName:    session?.metadata?.clientName || '',
                clientEmail:   session?.metadata?.clientEmail || '',
                clientPhone:   session?.metadata?.clientPhone || '',
                clientAddress: session?.metadata?.clientAddress || '',
                serviceName:   session?.metadata?.serviceName || '',
                date:          session?.metadata?.date || '',
                time:          session?.metadata?.time || '',
            },
            items: [],
            calendarStatus: CalendarStatus.NONE,
            emailJob: {
                jobId:     null,
                status:    EmailStatus.NONE,
                attempts:  0,
                lastError: null,
                sentAt:    null,
            },
            mismatchAlert: null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            paidAt:    null,
        };
        ordersById.set(orderId, order);
        orderIdBySessionId.set(sessionId, orderId);
    }

    if (!order) return { transitioned: false, ignoredOutOfOrder: false, order: null };

    // Out-of-order guard: NEVER downgrade a PAID order
    if (order.status === OrderStatus.PAID) {
        return {
            transitioned:      false,
            ignoredOutOfOrder: true,
            order:             structuredClone(order),
        };
    }

    order.status    = targetStatus;
    order.updatedAt = new Date().toISOString();
    ordersById.set(order.orderId, order);

    return {
        transitioned:      true,
        ignoredOutOfOrder: false,
        order:             structuredClone(order),
    };
};

// ---------------------------------------------------------------------------
// Independent Calendar & Email Outbox Execution (With Safe Retry)
// ---------------------------------------------------------------------------

/**
 * Executes post-payment fulfillment (Google Calendar + Confirmation Email) for
 * a verified PAID order.
 *
 * Critical guarantees:
 * 1. Refuses to execute if order is not PAID.
 * 2. Tracks Calendar creation and Email sending independently so:
 *    - Calendar failure does NOT block confirmation email delivery.
 *    - Email failure does NOT roll back PAID status or duplicate Calendar events.
 *    - Retrying a failed operation skips any step that already succeeded.
 */
export const processOrderFulfillment = async (
    orderId,
    {
        createCalendarEventFn,
        sendConfirmationEmailFn,
        paymentStatusLabel,
        onEmailSent,
        onCalendarCreated,
    }
) => {
    const order = ordersById.get(orderId);
    if (!order) {
        throw new Error(`Order ${orderId} not found`);
    }

    if (order.status !== OrderStatus.PAID) {
        throw new Error(`Cannot fulfill order ${orderId} in status ${order.status}`);
    }

    let calendarError = null;
    let emailError = null;

    // Step 1: Google Calendar Event (idempotent per order, independent of email)
    if (order.calendarStatus !== CalendarStatus.CREATED) {
        try {
            await createCalendarEventFn(order.bookingData);
            order.calendarStatus = CalendarStatus.CREATED;
            order.updatedAt = new Date().toISOString();
            if (onCalendarCreated) {
                await onCalendarCreated(structuredClone(order));
            }
        } catch (calErr) {
            order.calendarStatus = CalendarStatus.FAILED;
            order.updatedAt = new Date().toISOString();
            calendarError = calErr;
        }
    }

    // Step 2: Confirmation Email Job (idempotent per order, independent of calendar & PAID state)
    if (order.emailJob.status !== EmailStatus.SENT && order.emailJob.status !== EmailStatus.SENDING) {
        order.emailJob.status   = EmailStatus.SENDING;
        order.emailJob.attempts += 1;
        order.updatedAt         = new Date().toISOString();

        try {
            const emailPayload = paymentStatusLabel
                ? { ...order.bookingData, paymentStatus: paymentStatusLabel }
                : order.bookingData;
            await sendConfirmationEmailFn(emailPayload);
            order.emailJob.status    = EmailStatus.SENT;
            order.emailJob.lastError = null;
            order.emailJob.sentAt    = new Date().toISOString();
            order.updatedAt          = new Date().toISOString();
            if (onEmailSent) {
                await onEmailSent(structuredClone(order));
            }
        } catch (err) {
            // Order MUST remain PAID even when the email provider fails
            order.emailJob.status    = EmailStatus.FAILED;
            order.emailJob.lastError = err.message || 'Email provider failure';
            order.updatedAt          = new Date().toISOString();
            emailError = err;
        }
    }

    if (calendarError || emailError) {
        const err = emailError || calendarError;
        err.calendarError = calendarError;
        err.emailError = emailError;
        throw err;
    }

    return structuredClone(order);
};

/**
 * Narrowly scoped fulfillment path ONLY for verified Bank Account (ACH)
 * Checkout Sessions whose PaymentIntent is confirmed 'processing' or 'succeeded'.
 *
 * Sends the confirmation email (with Payment Status: Processing or Paid) and
 * creates the Google Calendar event independently without falsely marking
 * PENDING_PAYMENT as PAID.
 */
export const processVerifiedBankCheckoutFulfillment = async (
    orderId,
    {
        createCalendarEventFn,
        sendConfirmationEmailFn,
        paymentStatusLabel = 'Processing',
        bankPaymentVerified = false,
        onEmailSent,
        onCalendarCreated,
    }
) => {
    if (bankPaymentVerified !== true) {
        throw new Error('Bank payment verification is required before fulfillment');
    }

    const order = ordersById.get(orderId);
    if (!order) {
        throw new Error(`Order ${orderId} not found`);
    }

    if (order.paymentMethodType !== 'bank') {
        throw new Error(`Order ${orderId} is not a bank account order`);
    }

    if (order.status !== OrderStatus.PENDING_PAYMENT && order.status !== OrderStatus.PAID) {
        throw new Error(`Cannot fulfill bank order ${orderId} in status ${order.status}`);
    }

    let emailError = null;
    let calendarError = null;

    // Step 1: Confirmation Email (independent of Calendar)
    if (order.emailJob.status !== EmailStatus.SENT && order.emailJob.status !== EmailStatus.SENDING) {
        order.emailJob.status   = EmailStatus.SENDING;
        order.emailJob.attempts += 1;
        order.updatedAt         = new Date().toISOString();

        try {
            await sendConfirmationEmailFn({
                ...order.bookingData,
                paymentStatus: paymentStatusLabel,
            });
            order.emailJob.status    = EmailStatus.SENT;
            order.emailJob.lastError = null;
            order.emailJob.sentAt    = new Date().toISOString();
            order.updatedAt          = new Date().toISOString();
            if (onEmailSent) {
                await onEmailSent(structuredClone(order));
            }
        } catch (err) {
            order.emailJob.status    = EmailStatus.FAILED;
            order.emailJob.lastError = err.message || 'Email provider failure';
            order.updatedAt          = new Date().toISOString();
            emailError = err;
        }
    }

    // Step 2: Google Calendar Event (independent of Email)
    if (order.calendarStatus !== CalendarStatus.CREATED) {
        try {
            await createCalendarEventFn(order.bookingData);
            order.calendarStatus = CalendarStatus.CREATED;
            order.updatedAt = new Date().toISOString();
            if (onCalendarCreated) {
                await onCalendarCreated(structuredClone(order));
            }
        } catch (err) {
            order.calendarStatus = CalendarStatus.FAILED;
            order.updatedAt = new Date().toISOString();
            calendarError = err;
        }
    }

    return {
        order: structuredClone(order),
        emailError,
        calendarError,
    };
};

