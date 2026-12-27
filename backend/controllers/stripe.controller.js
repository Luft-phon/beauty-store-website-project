import Stripe from 'stripe';
import { getAbsoluteImageUrl } from '../utils/imageUrl.js';
import { createCalendarEvent } from '../services/calendar.service.js';
import { sendConfirmationEmail, sendPaymentFailedEmail } from '../services/email.service.js';
import {
    beginStripeSessionProcessing,
    completeStripeSessionProcessing,
    releaseStripeSessionProcessing,
} from '../services/stripeWebhookIdempotency.service.js';
import {
    OrderStatus,
    EmailStatus,
    CalendarStatus,
    validateOrderInput,
    signOrderIntegrity,
    createPendingOrder,
    bindSessionToOrder,
    getOrderById,
    getOrderBySessionId,
    acquireSessionLockAsync,
    hasProcessedWebhookEvent,
    markWebhookEventProcessed,
    verifyBankProcessingOrder,
    verifyAndMarkOrderPaid,
    transitionOrderFailureOrCancel,
    processOrderFulfillment,
} from '../services/order.service.js';

// ---------------------------------------------------------------------------
// Stripe client — initialised once at module load.
// In tests, the 'stripe' npm package is fully mocked via vi.mock('stripe'),
// so this import is replaced before any test code runs.
// ---------------------------------------------------------------------------
const stripe      = new Stripe(process.env.STRIPE_SECRET_KEY || 'sk_test_dummy');
const YOUR_DOMAIN = process.env.CLIENT_DOMAIN || 'http://localhost:3000';

/**
 * Checks whether the webhook event's livemode matches the configured Stripe secret key.
 * Prevents test-mode events from mutating live orders and vice versa.
 */
const isLivemodeConsistent = (event) => {
    if (typeof event?.livemode !== 'boolean') return true;
    const secretKey = process.env.STRIPE_SECRET_KEY || '';
    if (secretKey.startsWith('sk_live_') && event.livemode !== true) return false;
    if (secretKey.startsWith('sk_test_') && event.livemode !== false) return false;
    return true;
};

/**
 * Extracts a PaymentIntent ID string from a Checkout Session payload.
 */
const getPaymentIntentId = (session) => {
    if (!session?.payment_intent) return null;
    if (typeof session.payment_intent === 'string') return session.payment_intent;
    if (typeof session.payment_intent === 'object' && session.payment_intent.id) {
        return session.payment_intent.id;
    }
    return null;
};

/**
 * Best-effort persistence of non-PII fulfillment markers on the Stripe
 * PaymentIntent so duplicate email/Calendar creation is prevented even across
 * Render restarts between initial ACH Checkout and settlement.
 */
const persistPaymentIntentFulfillmentMetadata = async (paymentIntentId, metadataUpdates) => {
    if (!paymentIntentId || typeof stripe.paymentIntents?.update !== 'function') {
        return;
    }

    try {
        await stripe.paymentIntents.update(paymentIntentId, {
            metadata: metadataUpdates,
        });
    } catch (err) {
        console.error(
            `⚠️  Could not persist fulfillment metadata on PaymentIntent ${paymentIntentId}: ${err.message}`
        );
    }
};

// ---------------------------------------------------------------------------
// Stripe Webhook
// ---------------------------------------------------------------------------

/**
 * POST /api/stripe/webhook
 *
 * Relevant Checkout events handled here:
 * - checkout.session.completed
 *     Card/Apple Pay payment: process when payment_status === 'paid'.
 *     Bank Account (us_bank_account / ACH) payment: when payment_status !== 'paid',
 *     verify session.status === 'complete', legitimate backend order, amount/currency,
 *     and authoritative PaymentIntent ('processing' or 'succeeded' with us_bank_account).
 *     Keep order status as PENDING_PAYMENT, do NOT send confirmation email or
 *     create Google Calendar event, and wait for checkout.session.async_payment_succeeded.
 * - checkout.session.async_payment_succeeded
 *     Authoritative trigger for ACH settlement: verify session.payment_status === 'paid',
 *     original order integrity, PaymentIntent status === 'succeeded', payment method,
 *     amount, and currency; transition PENDING_PAYMENT -> PAID and run email + Calendar
 *     once per order (with independent retry on partial failure).
 * - checkout.session.async_payment_failed
 *     Authoritative event for ACH failure: transition original order to PAYMENT_FAILED
 *     (never downgrading PAID), do NOT send email or create Calendar event, and log
 *     Checkout Session ID and Order ID.
 * - payment_intent.payment_failed
 *     Logged only (does not pass PaymentIntent ID into Checkout Session order mapping).
 * - checkout.session.expired
 *     Checkout session expired before payment; transition to CANCELED (if not PAID).
 *
 * IMPORTANT: This handler MUST be mounted with express.raw({ type: 'application/json' })
 * BEFORE the global express.json() middleware — see app.js.
 */
export const handleWebhook = async (req, res) => {
    const sig = req.headers['stripe-signature'];
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

    if (!sig || !webhookSecret || !Buffer.isBuffer(req.body)) {
        console.error('❌ Webhook rejected: missing signature, webhook secret, or raw Buffer body.');
        return res.status(400).send('Webhook Error: Missing signature or raw request body');
    }

    let event;
    try {
        event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
    } catch (err) {
        console.error(`❌ Webhook Signature Error: ${err.message}`);
        return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    // Reject events from the wrong Stripe environment (test vs live)
    if (!isLivemodeConsistent(event)) {
        console.error(`❌ Webhook Livemode Mismatch for event ${event.id} (livemode=${event.livemode})`);
        return res.status(400).json({ error: 'Webhook livemode mismatch' });
    }

    // Event-level idempotency check
    if (event.id && hasProcessedWebhookEvent(event.id)) {
        return res.status(200).json({ received: true, duplicate: true });
    }

    const payloadObject = event.data?.object;
    const lockKey = payloadObject?.id || payloadObject?.metadata?.orderId || event.id;
    const lock = await acquireSessionLockAsync(lockKey, event.id);

    // Concurrent identical webhook protection: if another request is already
    // processing the same event in-flight, acknowledge without duplicating work.
    if (!lock.acquired) {
        console.log(`↩️  Concurrent webhook ignored for lock key ${lockKey}.`);
        return res.status(200).json({ received: true, duplicate: true });
    }

    try {
        // Re-check after lock acquisition in case the same event just finished
        if (event.id && hasProcessedWebhookEvent(event.id)) {
            return res.status(200).json({ received: true, duplicate: true });
        }

        switch (event.type) {
            case 'checkout.session.completed': {
                const session = payloadObject;
                if (!session) {
                    return res.status(400).json({ error: 'Missing checkout session object' });
                }

                if (session.payment_status === 'paid') {
                    return await handleVerifiedPaidSession(session, event, res, {
                        requireTrustedOrder: false,
                    });
                }

                // Narrowly scoped Bank Account (us_bank_account / ACH) processing workflow
                return await handleBankProcessingCheckout(session, event, res);
            }

            case 'checkout.session.async_payment_succeeded': {
                const session = payloadObject;
                if (!session || session.payment_status !== 'paid') {
                    console.error(
                        `❌ checkout.session.async_payment_succeeded received without payment_status="paid" ` +
                        `(session=${session?.id ?? 'unknown'}, payment_status=${session?.payment_status ?? 'unknown'}).`
                    );
                    return res.status(400).json({ error: 'Payment status is not paid' });
                }

                return await handleVerifiedPaidSession(session, event, res, {
                    requireTrustedOrder: true,
                });
            }

            case 'checkout.session.async_payment_failed': {
                const session = payloadObject;
                const result = transitionOrderFailureOrCancel(session, OrderStatus.PAYMENT_FAILED);
                if (event.id) markWebhookEventProcessed(event.id, event.type);

                if (result.ignoredOutOfOrder) {
                    console.warn(
                        `⚠️  Ignored out-of-order ${event.type} for already PAID order ` +
                        `(session=${session?.id ?? 'unknown'}, orderId=${result.order?.orderId ?? 'unknown'}).`
                    );
                } else {
                    const order = result.order;
                    console.warn(
                        `⚠️  ACH payment failed (${event.type}, session=${session?.id ?? 'unknown'}, ` +
                        `orderId=${order?.orderId ?? 'unknown'}, status=${OrderStatus.PAYMENT_FAILED}). ` +
                        `Confirmation email was NOT sent and Google Calendar event was NOT created.`
                    );

                    // Notify both customer and Le Charme Studio once per failed order transition
                    if (result.transitioned) {
                        const bookingData = order?.bookingData || session?.metadata || {};
                        try {
                            await sendPaymentFailedEmail({
                                clientName:    bookingData.clientName,
                                clientEmail:   bookingData.clientEmail,
                                clientPhone:   bookingData.clientPhone,
                                clientAddress: bookingData.clientAddress,
                                serviceName:   bookingData.serviceName,
                                date:          bookingData.date,
                                time:          bookingData.time,
                                orderId:       order?.orderId,
                                sessionId:     session?.id,
                            });
                        } catch (emailErr) {
                            console.error(
                                `⚠️  Failed to send ACH payment failure notification email ` +
                                `(session=${session?.id ?? 'unknown'}, orderId=${order?.orderId ?? 'unknown'}): ${emailErr.message}`
                            );
                        }
                    }
                }
                return res.status(200).json({ received: true });
            }

            case 'payment_intent.payment_failed': {
                // PaymentIntent ID (pi_...) differs from Checkout Session ID (cs_...).
                // For Checkout ACH payments, checkout.session.async_payment_failed is the
                // authoritative event for transitioning the order to PAYMENT_FAILED.
                if (event.id) markWebhookEventProcessed(event.id, event.type);
                console.warn(
                    `ℹ️  PaymentIntent failure event logged only (${event.type}, paymentIntent=${payloadObject?.id ?? 'unknown'}). ` +
                    `No Checkout order state modified.`
                );
                return res.status(200).json({ received: true });
            }

            case 'checkout.session.expired': {
                const session = payloadObject;
                const result = transitionOrderFailureOrCancel(session, OrderStatus.CANCELED);
                if (event.id) markWebhookEventProcessed(event.id, event.type);

                if (result.ignoredOutOfOrder) {
                    console.warn(
                        `⚠️  Ignored out-of-order checkout.session.expired for already PAID order ${result.order.orderId}.`
                    );
                }
                return res.status(200).json({ received: true });
            }

            case 'payment_intent.succeeded': {
                // Checkout fulfillment is handled exclusively via checkout.session.completed
                // and checkout.session.async_payment_succeeded to prevent double processing.
                if (event.id) markWebhookEventProcessed(event.id, event.type);
                return res.status(200).json({ received: true });
            }

            default: {
                console.log(`ℹ️  Unhandled Stripe event: ${event.type}`);
                if (event.id) markWebhookEventProcessed(event.id, event.type);
                return res.status(200).json({ received: true });
            }
        }
    } catch (err) {
        console.error(`❌ Webhook processing error (${event.type}):`, err.message);
        return res.status(500).json({ error: 'Webhook processing failed' });
    } finally {
        lock.release();
    }
};

/**
 * Narrowly scoped handler for verified Bank Account (us_bank_account / ACH)
 * Checkout completions where payment_status is not yet 'paid'.
 *
 * Verifies Checkout status === 'complete', legitimate backend order, amount &
 * currency, and authoritative Stripe PaymentIntent ('processing' or 'succeeded'
 * with actual payment method 'us_bank_account'). Keeps order status as
 * PENDING_PAYMENT and does NOT send confirmation email or create Google Calendar
 * event — waits for checkout.session.async_payment_succeeded to trigger fulfillment.
 */
const handleBankProcessingCheckout = async (session, event, res) => {
    const sessionId = session.id;

    // Out-of-order short-circuit: if this bound session is already PAID and
    // fully fulfilled, acknowledge without downgrading or calling Stripe.
    const existingOrder = sessionId ? getOrderBySessionId(sessionId) : null;
    if (
        existingOrder &&
        existingOrder.status === OrderStatus.PAID
    ) {
        if (event.id) markWebhookEventProcessed(event.id, event.type);
        console.log(
            `↩️  Late unpaid checkout.session.completed ignored for already PAID session ${sessionId}.`
        );
        return res.status(200).json({
            received:       true,
            duplicate:      true,
            orderId:        existingOrder.orderId,
            status:         OrderStatus.PAID,
            emailStatus:    existingOrder.emailJob.status,
            calendarStatus: existingOrder.calendarStatus,
        });
    }

    if (session.status !== 'complete') {
        console.warn(
            `⚠️  Unpaid checkout.session.completed rejected: session status is "${session.status ?? 'unknown'}" ` +
            `(session=${sessionId ?? 'unknown'}).`
        );
        return res.status(400).json({ error: 'Checkout session status is not complete' });
    }

    const paymentIntentId = getPaymentIntentId(session);
    if (!paymentIntentId) {
        console.warn(
            `⚠️  Unpaid checkout.session.completed rejected: missing PaymentIntent ` +
            `(session=${sessionId ?? 'unknown'}).`
        );
        return res.status(400).json({ error: 'Missing PaymentIntent for bank checkout verification' });
    }

    if (typeof stripe.paymentIntents?.retrieve !== 'function') {
        throw new Error('Stripe PaymentIntents retrieve API is unavailable');
    }

    const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId, {
        expand: ['payment_method'],
    });

    const verification = verifyBankProcessingOrder(session, paymentIntent);

    if (!verification.valid) {
        if (verification.alreadyTerminalFailure) {
            if (event.id) markWebhookEventProcessed(event.id, event.type);
            console.warn(
                `⚠️  Ignored late checkout.session.completed for terminal order ` +
                `(session=${sessionId ?? 'unknown'}, status=${verification.order?.status}).`
            );
            return res.status(200).json({
                received: true,
                status:   verification.order?.status,
            });
        }

        console.error(
            `🚨 Bank checkout verification failed: ${verification.reason} ` +
            `(session=${sessionId ?? 'unknown'}, order=${verification.order?.orderId ?? 'unknown'}).`
        );
        return res.status(verification.httpStatus || 400).json({
            error: verification.reason,
        });
    }

    const { order, alreadyPaid, paymentIntentStatus } = verification;

    if (alreadyPaid) {
        if (event.id) markWebhookEventProcessed(event.id, event.type);
        return res.status(200).json({
            received:       true,
            duplicate:      true,
            orderId:        order.orderId,
            status:         OrderStatus.PAID,
            emailStatus:    order.emailJob.status,
            calendarStatus: order.calendarStatus,
        });
    }

    // Verified ACH Checkout while processing (or awaiting async_payment_succeeded):
    // Keep status PENDING_PAYMENT, do NOT send confirmation email, do NOT create Calendar event.
    if (event.id) markWebhookEventProcessed(event.id, event.type);
    console.log(
        `⏳ Verified ACH checkout awaiting settlement ` +
        `(session=${sessionId ?? 'unknown'}, orderId=${order.orderId}, ` +
        `paymentIntentStatus=${paymentIntentStatus ?? 'unknown'}, status=${order.status}). ` +
        `Waiting for checkout.session.async_payment_succeeded.`
    );

    return res.status(200).json({
        received:       true,
        orderId:        order.orderId,
        status:         OrderStatus.PENDING_PAYMENT,
        emailStatus:    order.emailJob.status,
        calendarStatus: order.calendarStatus,
    });
};

/**
 * Verifies payment amount & currency, atomically marks the order PAID, and
 * triggers Calendar + Confirmation Email exactly once per logical order.
 */
const handleVerifiedPaidSession = async (session, event, res, options = {}) => {
    const { requireTrustedOrder = false } = options;
    const sessionId = session.id;
    const paymentIntentId = getPaymentIntentId(session);

    // Retrieve PaymentIntent when present on async_payment_succeeded (or Bank orders)
    // so durable fulfillment markers survive Render restarts and amounts/status are verified.
    let paymentIntent = null;
    if (
        paymentIntentId &&
        (event.type === 'checkout.session.async_payment_succeeded' || requireTrustedOrder) &&
        typeof stripe.paymentIntents?.retrieve === 'function'
    ) {
        paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId, {
            expand: ['payment_method'],
        });

        // For ACH settlement (async_payment_succeeded), verify PaymentIntent actually succeeded
        if (event.type === 'checkout.session.async_payment_succeeded') {
            if (!paymentIntent || paymentIntent.status !== 'succeeded') {
                console.error(
                    `🚨 ACH settlement rejected: PaymentIntent status is "${paymentIntent?.status ?? 'missing'}" ` +
                    `(session=${sessionId ?? 'unknown'}, paymentIntent=${paymentIntentId}).`
                );
                return res.status(400).json({
                    error: `PaymentIntent status "${paymentIntent?.status ?? 'missing'}" is not succeeded`,
                });
            }

            const actualMethod =
                typeof paymentIntent.payment_method === 'object' && paymentIntent.payment_method?.type
                    ? paymentIntent.payment_method.type
                    : paymentIntent.latest_charge?.payment_method_details?.type || null;

            if (actualMethod && actualMethod !== 'us_bank_account') {
                console.error(
                    `🚨 ACH settlement rejected: actual payment method "${actualMethod}" is not us_bank_account ` +
                    `(session=${sessionId ?? 'unknown'}, paymentIntent=${paymentIntentId}).`
                );
                return res.status(400).json({
                    error: `Actual payment method "${actualMethod}" is not us_bank_account`,
                });
            }
        }
    }

    // Step 1: Atomic database/store transition (PENDING_PAYMENT -> PAID + Email Outbox Queued)
    // If the database transaction fails, this throws and returns HTTP 500 before any email is sent.
    const verification = verifyAndMarkOrderPaid(session, {
        requireTrustedOrder,
        paymentIntent,
    });

    if (
        verification.untrustedOrder ||
        verification.invalidState ||
        verification.amountMismatch ||
        verification.currencyMismatch
    ) {
        const errorReason =
            verification.error ||
            verification.order?.mismatchAlert ||
            'Payment amount or currency mismatch';
        console.error(
            `🚨 CRITICAL SECURITY ALERT: ${errorReason} ` +
            `(session=${sessionId}, order=${verification.order?.orderId ?? 'unknown'}). Refusing to mark order PAID.`
        );
        return res.status(400).json({ error: errorReason });
    }

    const { order } = verification;

    // Step 2: Check if both email and calendar are already completed
    // (e.g. Bank ACH was confirmed on checkout.session.completed, OR duplicate webhook)
    if (
        order.calendarStatus === CalendarStatus.CREATED &&
        order.emailJob.status === EmailStatus.SENT
    ) {
        completeStripeSessionProcessing(sessionId);
        if (event.id) markWebhookEventProcessed(event.id, event.type);

        if (verification.alreadyPaid) {
            console.log(`↩️  Duplicate Stripe success ignored for already-fulfilled session ${sessionId}.`);
            return res.status(200).json({ received: true, duplicate: true });
        }

        console.log(
            `✅ Order ${order.orderId} updated to PAID from ${event.type}; ` +
            `booking confirmation email and Google Calendar event were already completed.`
        );
        return res.status(200).json({
            received:       true,
            orderId:        order.orderId,
            status:         OrderStatus.PAID,
            emailStatus:    order.emailJob.status,
            calendarStatus: order.calendarStatus,
        });
    }

    if (!beginStripeSessionProcessing(sessionId)) {
        console.log(`↩️  Duplicate Stripe success ignored for session ${sessionId}.`);
        return res.status(200).json({ received: true, duplicate: true });
    }

    // For Card/Apple Pay, paymentStatusLabel remains undefined (email template unchanged).
    // For a Bank order whose first confirmation email is sent after payment succeeded, display "Paid".
    const paymentStatusLabel = order.paymentMethodType === 'bank' ? 'Paid' : undefined;

    // Step 3: Execute remaining fulfillment (Calendar + Email Outbox Job)
    // Email/Calendar failures do NOT roll back the PAID order state.
    try {
        await processOrderFulfillment(order.orderId, {
            createCalendarEventFn:   createCalendarEvent,
            sendConfirmationEmailFn: sendConfirmationEmail,
            paymentStatusLabel,
            onEmailSent: paymentIntentId
                ? async (updatedOrder) => {
                      await persistPaymentIntentFulfillmentMetadata(paymentIntentId, {
                          lecharme_order_id:     updatedOrder.orderId,
                          lecharme_email_status: EmailStatus.SENT,
                          ...(paymentStatusLabel ? { lecharme_email_payment_status: paymentStatusLabel } : {}),
                      });
                  }
                : undefined,
            onCalendarCreated: paymentIntentId
                ? async (updatedOrder) => {
                      await persistPaymentIntentFulfillmentMetadata(paymentIntentId, {
                          lecharme_order_id:        updatedOrder.orderId,
                          lecharme_calendar_status: CalendarStatus.CREATED,
                      });
                  }
                : undefined,
        });

        completeStripeSessionProcessing(sessionId);
        if (event.id) markWebhookEventProcessed(event.id, event.type);

        console.log(`✅ Stripe session ${sessionId ?? 'unknown'} processed from ${event.type}.`);
        return res.status(200).json({ received: true, orderId: order.orderId, status: OrderStatus.PAID });
    } catch (fulfillmentError) {
        // Release session lock so a retry can re-attempt the failed email/calendar step
        // while order.status remains permanently PAID in the order store.
        releaseStripeSessionProcessing(sessionId);
        const currentOrder = getOrderById(order.orderId);
        console.error(
            `⚠️  Order ${order.orderId} is PAID, but post-payment fulfillment encountered an error: ` +
            `${fulfillmentError.message}. Email=${currentOrder?.emailJob?.status}, Calendar=${currentOrder?.calendarStatus}.`
        );
        return res.status(200).json({
            received:       true,
            orderId:        order.orderId,
            status:         OrderStatus.PAID,
            emailStatus:    currentOrder?.emailJob?.status || EmailStatus.FAILED,
            calendarStatus: currentOrder?.calendarStatus || CalendarStatus.FAILED,
        });
    }
};

// ---------------------------------------------------------------------------
// Create Checkout Session
// ---------------------------------------------------------------------------

/**
 * POST /create-checkout-session
 * Validates order items and server-side prices, records the order with
 * PENDING_PAYMENT status, and creates a Stripe hosted Checkout Session.
 *
 * CRITICAL: Never sends a confirmation email here.
 */
export const createCheckoutSession = async (req, res) => {
    try {
        const validation = validateOrderInput(req.body);
        if (!validation.valid) {
            return res.status(400).json({ error: validation.error });
        }

        const {
            items,
            date,
            time,
            clientName,
            clientEmail,
            clientPhone,
            clientAddress,
            serviceName,
            paymentMethodType,
        } = req.body;

        // 1. Store order in PENDING_PAYMENT status before initiating Stripe session
        const pendingOrder = createPendingOrder({
            expectedAmountCents: validation.expectedAmountCents,
            currency:            'usd',
            paymentMethodType,
            bookingData: {
                clientName,
                clientEmail,
                clientPhone,
                clientAddress: clientAddress || '',
                serviceName:   serviceName || '',
                date,
                time,
            },
            items: validation.normalizedItems,
        });

        const line_items = items.map(item => ({
            price_data: {
                currency: 'usd',
                product_data: {
                    name: item.name,
                    images: getAbsoluteImageUrl(item.image) ? [getAbsoluteImageUrl(item.image)] : [],
                },
                unit_amount: Math.round(item.price * 100),
            },
            quantity: 1,
        }));

        const orderIntegrity = signOrderIntegrity({
            orderId:             pendingOrder.orderId,
            expectedAmountCents: pendingOrder.expectedAmountCents,
            expectedCurrency:    pendingOrder.currency,
            paymentMethodType:   pendingOrder.paymentMethodType,
        });

        // 2. Create Stripe Checkout Session
        const session = await stripe.checkout.sessions.create({
            payment_method_types: paymentMethodType === 'bank' ? ['us_bank_account'] : ['card'],
            line_items,
            mode: 'payment',
            metadata: {
                orderId:             pendingOrder.orderId,
                expectedAmountCents: String(pendingOrder.expectedAmountCents),
                expectedCurrency:    pendingOrder.currency,
                paymentMethodType:   pendingOrder.paymentMethodType,
                orderIntegrity,
                clientName,
                clientEmail,
                clientPhone,
                clientAddress: clientAddress || '',
                serviceName:   serviceName || '',
                date,
                time,
            },
            success_url: `${YOUR_DOMAIN}/payment-success?session_id={CHECKOUT_SESSION_ID}`,
            // success_url: `http://localhost:3000/payment-success?session_id={CHECKOUT_SESSION_ID}`,
            cancel_url:  `${YOUR_DOMAIN}/payment-canceled`,
        });

        if (session?.id) {
            bindSessionToOrder(pendingOrder.orderId, session.id);
        }

        res.json({ url: session.url });
    } catch (error) {
        console.error('❌ Stripe checkout error:', error.message);
        res.status(500).json({ error: 'Payment failed' });
    }
};

// ---------------------------------------------------------------------------
// Retrieve Order / Session Payment Status (Read-Only)
// ---------------------------------------------------------------------------

/**
 * GET /api/stripe/session-status?session_id=...&order_id=...
 * Read-only endpoint that returns the backend-verified order and email status.
 * Never mutates order state or triggers confirmation emails.
 */
export const getSessionStatus = (req, res) => {
    const { session_id: sessionId, order_id: orderId } = req.query;

    if (!sessionId && !orderId) {
        return res.status(400).json({ error: 'session_id or order_id query parameter is required' });
    }

    const order = sessionId
        ? getOrderBySessionId(String(sessionId))
        : getOrderById(String(orderId));

    if (!order) {
        return res.status(404).json({ error: 'Order not found' });
    }

    return res.status(200).json({
        orderId:           order.orderId,
        sessionId:         order.sessionId,
        status:            order.status,
        paymentMethodType: order.paymentMethodType,
        emailStatus:       order.emailJob.status,
        calendarStatus:    order.calendarStatus,
        bookingData:       order.bookingData,
    });
};

// ---------------------------------------------------------------------------
// Retry Failed Confirmation Email for a Verified PAID Order
// ---------------------------------------------------------------------------

/**
 * POST /api/stripe/retry-email
 * Safely retries a failed confirmation email for an already PAID order without
 * duplicating Calendar events or sending duplicate emails if already SENT.
 */
export const retryOrderEmail = async (req, res) => {
    try {
        const { orderId, sessionId } = req.body || {};
        const order = orderId
            ? getOrderById(orderId)
            : getOrderBySessionId(sessionId);

        if (!order) {
            return res.status(404).json({ error: 'Order not found' });
        }

        if (order.status !== OrderStatus.PAID) {
            return res.status(409).json({
                error: `Cannot send confirmation email for order in status ${order.status}`,
            });
        }

        if (
            order.emailJob.status === EmailStatus.SENT &&
            order.calendarStatus === CalendarStatus.CREATED
        ) {
            return res.status(200).json({
                orderId:        order.orderId,
                status:         order.status,
                emailStatus:    EmailStatus.SENT,
                calendarStatus: CalendarStatus.CREATED,
                duplicate:      true,
            });
        }

        const paymentStatusLabel = order.paymentMethodType === 'bank' ? 'Paid' : undefined;

        const updatedOrder = await processOrderFulfillment(order.orderId, {
            createCalendarEventFn:   createCalendarEvent,
            sendConfirmationEmailFn: sendConfirmationEmail,
            paymentStatusLabel,
        });

        completeStripeSessionProcessing(updatedOrder.sessionId);

        return res.status(200).json({
            orderId:        updatedOrder.orderId,
            status:         updatedOrder.status,
            emailStatus:    updatedOrder.emailJob.status,
            calendarStatus: updatedOrder.calendarStatus,
        });
    } catch (error) {
        return res.status(500).json({ error: error.message || 'Email retry failed' });
    }
};
