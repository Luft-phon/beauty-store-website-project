/**
 * backend/tests/stripe.test.js
 *
 * Comprehensive automated test suite for:
 * 1. POST /create-checkout-session (Order creation, server-side price validation, PENDING_PAYMENT state)
 * 2. POST /api/stripe/webhook (Signature verification, card vs ACH lifecycle, idempotency,
 *    out-of-order protection, concurrency, amount mismatch, DB failure, email retry resilience)
 * 3. GET  /api/stripe/session-status (Read-only status verification)
 * 4. POST /api/stripe/retry-email (Safe retry of failed confirmation email for PAID orders)
 * 5. POST /api/calendar/create-event (Authorization & verified payment enforcement)
 *
 * Safety guarantees (no live Stripe, Google Calendar, or Resend calls):
 * - 'stripe', '../services/calendar.service.js', and '../services/email.service.js'
 *   are mocked via vi.mock() + vi.hoisted() before app.js is imported.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';

// ---------------------------------------------------------------------------
// vi.hoisted() — runs at hoist-time so mocks are available inside vi.mock()
// ---------------------------------------------------------------------------
const {
    mockSessionsCreate,
    mockConstructEvent,
    mockPaymentIntentsRetrieve,
    mockPaymentIntentsUpdate,
    mockStripeInstance,
    mockCreateCalendarEvent,
    mockSendConfirmationEmail,
    mockSendPaymentFailedEmail,
} = vi.hoisted(() => {
    const mockSessionsCreate         = vi.fn();
    const mockConstructEvent         = vi.fn();
    const mockPaymentIntentsRetrieve = vi.fn();
    const mockPaymentIntentsUpdate   = vi.fn();
    const mockCreateCalendarEvent    = vi.fn();
    const mockSendConfirmationEmail  = vi.fn();
    const mockSendPaymentFailedEmail = vi.fn();

    const mockStripeInstance = {
        checkout: {
            sessions: {
                create: mockSessionsCreate,
            },
        },
        paymentIntents: {
            retrieve: mockPaymentIntentsRetrieve,
            update:   mockPaymentIntentsUpdate,
        },
        webhooks: {
            constructEvent: mockConstructEvent,
        },
    };

    return {
        mockSessionsCreate,
        mockConstructEvent,
        mockPaymentIntentsRetrieve,
        mockPaymentIntentsUpdate,
        mockStripeInstance,
        mockCreateCalendarEvent,
        mockSendConfirmationEmail,
        mockSendPaymentFailedEmail,
    };
});

vi.mock('stripe', () => {
    const MockStripe = vi.fn(() => mockStripeInstance);
    return { default: MockStripe };
});

vi.mock('../services/calendar.service.js', () => ({
    createCalendarEvent: mockCreateCalendarEvent,
}));

vi.mock('../services/email.service.js', () => ({
    sendConfirmationEmail:  mockSendConfirmationEmail,
    sendPaymentFailedEmail: mockSendPaymentFailedEmail,
    sendInquiryEmail:       vi.fn(),
}));

import app from '../app.js';
import {
    OrderStatus,
    EmailStatus,
    CalendarStatus,
    getOrderBySessionId,
    getOrderById,
    resetOrderStoreForTests,
    setSimulatedDbFailureForTests,
} from '../services/order.service.js';
import { resetStripeIdempotencyForTests } from '../services/stripeWebhookIdempotency.service.js';

// ---------------------------------------------------------------------------
// Shared test fixtures
// ---------------------------------------------------------------------------
const VALID_REQUEST_BODY = {
    items: [
        {
            name:  'Bridal Makeup — Full Package',
            price: 300,
            image: '/images/services/bridal.jpg',
        },
    ],
    date:              '2026-12-15',
    time:              '10:00',
    clientName:        'Jane Doe',
    clientEmail:       'jane@example.com',
    clientPhone:       '714-555-0123',
    clientAddress:     '123 Ocean View Dr, Huntington Beach, CA',
    serviceName:       'Bridal Makeup — Full Package',
    paymentMethodType: 'card',
};

const MOCK_CHECKOUT_URL = 'https://checkout.stripe.com/test-session';
const MOCK_SESSION_ID   = 'cs_test_a1b2c3d4e5f6';

/**
 * Helper to send a raw JSON webhook payload with a Stripe-Signature header.
 */
const sendWebhookRequest = (payloadObj, signature = 't=1700000000,v1=valid_test_sig') => {
    const rawBuffer = Buffer.from(JSON.stringify(payloadObj), 'utf8');
    return request(app)
        .post('/api/stripe/webhook')
        .set('Stripe-Signature', signature)
        .set('Content-Type', 'application/json')
        .send(rawBuffer);
};

// ---------------------------------------------------------------------------
// Test Suite
// ---------------------------------------------------------------------------

describe('Stripe Payment Workflow, Webhooks & Order State Machine', () => {

    beforeEach(() => {
        mockSessionsCreate.mockReset();
        mockConstructEvent.mockReset();
        mockPaymentIntentsRetrieve.mockReset();
        mockPaymentIntentsUpdate.mockReset();
        mockCreateCalendarEvent.mockReset();
        mockSendConfirmationEmail.mockReset();
        mockSendPaymentFailedEmail.mockReset();

        mockPaymentIntentsUpdate.mockResolvedValue({ id: 'pi_test_updated' });
        mockCreateCalendarEvent.mockResolvedValue(undefined);
        mockSendConfirmationEmail.mockResolvedValue({ id: 'email_test_123' });
        mockSendPaymentFailedEmail.mockResolvedValue({ id: 'email_failed_123' });

        resetOrderStoreForTests();
        resetStripeIdempotencyForTests();
    });

    // =========================================================================
    // PART 1: POST /create-checkout-session (Existing + Hardened Validation)
    // =========================================================================

    describe('POST /create-checkout-session', () => {

        describe('success case', () => {
            it('returns HTTP 200 with the Stripe checkout URL', async () => {
                mockSessionsCreate.mockResolvedValueOnce({ id: MOCK_SESSION_ID, url: MOCK_CHECKOUT_URL });

                const res = await request(app)
                    .post('/create-checkout-session')
                    .send(VALID_REQUEST_BODY);

                expect(res.status).toBe(200);
                expect(res.body).toEqual({ url: MOCK_CHECKOUT_URL });
            });

            it('calls stripe.checkout.sessions.create exactly once', async () => {
                mockSessionsCreate.mockResolvedValueOnce({ id: MOCK_SESSION_ID, url: MOCK_CHECKOUT_URL });

                await request(app)
                    .post('/create-checkout-session')
                    .send(VALID_REQUEST_BODY);

                expect(mockSessionsCreate).toHaveBeenCalledTimes(1);
            });

            it('calls Stripe with mode: "payment"', async () => {
                mockSessionsCreate.mockResolvedValueOnce({ id: MOCK_SESSION_ID, url: MOCK_CHECKOUT_URL });

                await request(app)
                    .post('/create-checkout-session')
                    .send(VALID_REQUEST_BODY);

                const [calledWith] = mockSessionsCreate.mock.calls[0];
                expect(calledWith.mode).toBe('payment');
            });

            it('maps items to Stripe line_items format correctly', async () => {
                mockSessionsCreate.mockResolvedValueOnce({ id: MOCK_SESSION_ID, url: MOCK_CHECKOUT_URL });

                await request(app)
                    .post('/create-checkout-session')
                    .send(VALID_REQUEST_BODY);

                const [calledWith] = mockSessionsCreate.mock.calls[0];
                expect(calledWith.line_items).toHaveLength(1);
                expect(calledWith.line_items[0]).toMatchObject({
                    price_data: {
                        currency: 'usd',
                        product_data: { name: 'Bridal Makeup — Full Package' },
                        unit_amount: 30000, // $300 * 100 cents
                    },
                    quantity: 1,
                });
            });

            it('includes all booking fields and orderId in Stripe metadata', async () => {
                mockSessionsCreate.mockResolvedValueOnce({ id: MOCK_SESSION_ID, url: MOCK_CHECKOUT_URL });

                await request(app)
                    .post('/create-checkout-session')
                    .send(VALID_REQUEST_BODY);

                const [calledWith] = mockSessionsCreate.mock.calls[0];
                expect(calledWith.metadata).toMatchObject({
                    clientName:    'Jane Doe',
                    clientEmail:   'jane@example.com',
                    clientPhone:   '714-555-0123',
                    clientAddress: '123 Ocean View Dr, Huntington Beach, CA',
                    serviceName:   'Bridal Makeup — Full Package',
                    date:          '2026-12-15',
                    time:          '10:00',
                });
                expect(calledWith.metadata.orderId).toMatch(/^ord_/);
            });

            it('includes success_url and cancel_url', async () => {
                mockSessionsCreate.mockResolvedValueOnce({ id: MOCK_SESSION_ID, url: MOCK_CHECKOUT_URL });

                await request(app)
                    .post('/create-checkout-session')
                    .send(VALID_REQUEST_BODY);

                const [calledWith] = mockSessionsCreate.mock.calls[0];
                expect(calledWith.success_url).toContain('/payment-success');
                expect(calledWith.cancel_url).toContain('/payment-canceled');
            });

            it('uses payment_method_types: ["card"] for card payment', async () => {
                mockSessionsCreate.mockResolvedValueOnce({ id: MOCK_SESSION_ID, url: MOCK_CHECKOUT_URL });

                await request(app)
                    .post('/create-checkout-session')
                    .send({ ...VALID_REQUEST_BODY, paymentMethodType: 'card' });

                const [calledWith] = mockSessionsCreate.mock.calls[0];
                expect(calledWith.payment_method_types).toEqual(['card']);
            });

            it('uses payment_method_types: ["us_bank_account"] for bank payment', async () => {
                mockSessionsCreate.mockResolvedValueOnce({ id: MOCK_SESSION_ID, url: MOCK_CHECKOUT_URL });

                await request(app)
                    .post('/create-checkout-session')
                    .send({ ...VALID_REQUEST_BODY, paymentMethodType: 'bank' });

                const [calledWith] = mockSessionsCreate.mock.calls[0];
                expect(calledWith.payment_method_types).toEqual(['us_bank_account']);
            });
        });

        describe('input & server-side price validation', () => {
            it('rejects empty items array with HTTP 400', async () => {
                const res = await request(app)
                    .post('/create-checkout-session')
                    .send({ ...VALID_REQUEST_BODY, items: [] });

                expect(res.status).toBe(400);
                expect(mockSessionsCreate).not.toHaveBeenCalled();
            });

            it('rejects negative or zero item prices with HTTP 400', async () => {
                const res = await request(app)
                    .post('/create-checkout-session')
                    .send({
                        ...VALID_REQUEST_BODY,
                        items: [{ name: 'Bridal Makeup', price: -50, image: '' }],
                    });

                expect(res.status).toBe(400);
                expect(mockSessionsCreate).not.toHaveBeenCalled();
            });

            it('rejects client-side price manipulation for known catalog services with HTTP 400', async () => {
                // "Bridal All-Day Service" is $1350 in catalog (50% deposit = $675).
                // Attempting to pay $1.00 must be rejected.
                const res = await request(app)
                    .post('/create-checkout-session')
                    .send({
                        ...VALID_REQUEST_BODY,
                        items: [{ name: 'Deposit: Bridal All-Day Service', price: 1.00, image: '' }],
                    });

                expect(res.status).toBe(400);
                expect(res.body.error).toMatch(/Price mismatch/i);
                expect(mockSessionsCreate).not.toHaveBeenCalled();
            });

            it('accepts valid 50% deposit + card processing fee for known catalog services', async () => {
                mockSessionsCreate.mockResolvedValueOnce({ id: MOCK_SESSION_ID, url: MOCK_CHECKOUT_URL });

                // "Bridal All-Day Service" = $1350 -> 50% deposit = $675.00
                // Card fee = ((675 + 0.30) / (1 - 0.029)) - 675 = 20.47
                const res = await request(app)
                    .post('/create-checkout-session')
                    .send({
                        ...VALID_REQUEST_BODY,
                        items: [
                            { name: 'Deposit: Bridal All-Day Service', price: 675, image: '' },
                            { name: 'Card Processing Fee (2.9% + $0.30)', price: 20.47, image: '' },
                        ],
                    });

                expect(res.status).toBe(200);
                expect(mockSessionsCreate).toHaveBeenCalledTimes(1);
            });
        });

        describe('Stripe SDK failure', () => {
            it('returns HTTP 500 with { error: "Payment failed" } when Stripe throws', async () => {
                mockSessionsCreate.mockRejectedValueOnce(
                    new Error('Your card was declined.')
                );

                const res = await request(app)
                    .post('/create-checkout-session')
                    .send(VALID_REQUEST_BODY);

                expect(res.status).toBe(500);
                expect(res.body).toEqual({ error: 'Payment failed' });
            });

            it('returns HTTP 500 for network-level Stripe errors', async () => {
                mockSessionsCreate.mockRejectedValueOnce(
                    new Error('connect ECONNREFUSED 127.0.0.1:443')
                );

                const res = await request(app)
                    .post('/create-checkout-session')
                    .send(VALID_REQUEST_BODY);

                expect(res.status).toBe(500);
                expect(res.body).toEqual({ error: 'Payment failed' });
            });
        });
    });

    // =========================================================================
    // PART 2: Critical Scenarios Matrix (Scenarios 1 – 14)
    // =========================================================================

    describe('Critical Payment & Webhook Scenarios', () => {

        // Scenario 1 & 2: Order created & Checkout Session created
        it('Scenario 1 & 2: Creating an order and Checkout Session stores PENDING_PAYMENT and sends NO confirmation email', async () => {
            mockSessionsCreate.mockResolvedValueOnce({ id: MOCK_SESSION_ID, url: MOCK_CHECKOUT_URL });

            const res = await request(app)
                .post('/create-checkout-session')
                .send(VALID_REQUEST_BODY);

            expect(res.status).toBe(200);

            const order = getOrderBySessionId(MOCK_SESSION_ID);
            expect(order).not.toBeNull();
            expect(order.status).toBe(OrderStatus.PENDING_PAYMENT);
            expect(order.expectedAmountCents).toBe(30000);
            expect(order.emailJob.status).toBe(EmailStatus.NONE);

            // Critical rule: NO email or calendar event on order/checkout creation
            expect(mockSendConfirmationEmail).not.toHaveBeenCalled();
            expect(mockCreateCalendarEvent).not.toHaveBeenCalled();
        });

        // Scenario 3: Customer reaches success page
        it('Scenario 3: Customer reaching success page (GET /api/stripe/session-status) does NOT mark order PAID or send confirmation email', async () => {
            mockSessionsCreate.mockResolvedValueOnce({ id: MOCK_SESSION_ID, url: MOCK_CHECKOUT_URL });
            await request(app).post('/create-checkout-session').send(VALID_REQUEST_BODY);

            const statusRes = await request(app)
                .get(`/api/stripe/session-status?session_id=${MOCK_SESSION_ID}`);

            expect(statusRes.status).toBe(200);
            expect(statusRes.body.status).toBe(OrderStatus.PENDING_PAYMENT);
            expect(statusRes.body.paymentMethodType).toBe('card');
            expect(statusRes.body.emailStatus).toBe(EmailStatus.NONE);
            expect(mockSendConfirmationEmail).not.toHaveBeenCalled();
            expect(mockCreateCalendarEvent).not.toHaveBeenCalled();
        });

        // Scenario 4: Payment succeeds
        it('Scenario 4: Verified payment success marks order PAID and sends confirmation email once', async () => {
            mockSessionsCreate.mockResolvedValueOnce({ id: MOCK_SESSION_ID, url: MOCK_CHECKOUT_URL });
            await request(app).post('/create-checkout-session').send(VALID_REQUEST_BODY);
            const createdOrder = getOrderBySessionId(MOCK_SESSION_ID);

            const eventPayload = {
                id: 'evt_paid_1',
                type: 'checkout.session.completed',
                livemode: false,
                data: {
                    object: {
                        id: MOCK_SESSION_ID,
                        payment_status: 'paid',
                        amount_total: 30000,
                        currency: 'usd',
                        metadata: {
                            orderId:       createdOrder.orderId,
                            clientName:    VALID_REQUEST_BODY.clientName,
                            clientEmail:   VALID_REQUEST_BODY.clientEmail,
                            clientPhone:   VALID_REQUEST_BODY.clientPhone,
                            clientAddress: VALID_REQUEST_BODY.clientAddress,
                            serviceName:   VALID_REQUEST_BODY.serviceName,
                            date:          VALID_REQUEST_BODY.date,
                            time:          VALID_REQUEST_BODY.time,
                        },
                    },
                },
            };

            mockConstructEvent.mockReturnValueOnce(eventPayload);

            const webhookRes = await sendWebhookRequest(eventPayload);
            expect(webhookRes.status).toBe(200);

            const updatedOrder = getOrderById(createdOrder.orderId);
            expect(updatedOrder.status).toBe(OrderStatus.PAID);
            expect(updatedOrder.emailJob.status).toBe(EmailStatus.SENT);
            expect(updatedOrder.calendarStatus).toBe(CalendarStatus.CREATED);

            expect(mockCreateCalendarEvent).toHaveBeenCalledTimes(1);
            expect(mockSendConfirmationEmail).toHaveBeenCalledTimes(1);
        });

        // Scenario 5: Payment fails
        it('Scenario 5: Payment failure marks order PAYMENT_FAILED and sends NO confirmation email', async () => {
            mockSessionsCreate.mockResolvedValueOnce({ id: MOCK_SESSION_ID, url: MOCK_CHECKOUT_URL });
            await request(app).post('/create-checkout-session').send({
                ...VALID_REQUEST_BODY,
                paymentMethodType: 'bank',
            });
            const createdOrder = getOrderBySessionId(MOCK_SESSION_ID);

            const failedEvent = {
                id: 'evt_failed_1',
                type: 'checkout.session.async_payment_failed',
                livemode: false,
                data: {
                    object: {
                        id: MOCK_SESSION_ID,
                        payment_status: 'unpaid',
                        amount_total: 30000,
                        currency: 'usd',
                        metadata: { orderId: createdOrder.orderId, clientEmail: VALID_REQUEST_BODY.clientEmail },
                    },
                },
            };

            mockConstructEvent.mockReturnValueOnce(failedEvent);

            const res = await sendWebhookRequest(failedEvent);
            expect(res.status).toBe(200);

            const updatedOrder = getOrderById(createdOrder.orderId);
            expect(updatedOrder.status).toBe(OrderStatus.PAYMENT_FAILED);
            expect(updatedOrder.emailJob.status).toBe(EmailStatus.NONE);
            expect(mockSendConfirmationEmail).not.toHaveBeenCalled();
            expect(mockCreateCalendarEvent).not.toHaveBeenCalled();
        });

        // Scenario 6: Bank Account (ACH) processing sends NO email/Calendar; async_payment_succeeded triggers fulfillment once
        it('Scenario 6: Valid Bank Checkout (processing) keeps order PENDING_PAYMENT with NO email and NO Calendar event, then async_payment_succeeded marks PAID and triggers email + Calendar exactly once', async () => {
            const MOCK_PI_ID = 'pi_test_ach_scenario6';
            mockSessionsCreate.mockResolvedValueOnce({ id: MOCK_SESSION_ID, url: MOCK_CHECKOUT_URL });
            await request(app).post('/create-checkout-session').send({
                ...VALID_REQUEST_BODY,
                paymentMethodType: 'bank',
            });
            const createdOrder = getOrderBySessionId(MOCK_SESSION_ID);
            const [createdSessionParams] = mockSessionsCreate.mock.calls[0];

            // Step A: checkout.session.completed arrives with status='complete', payment_status='unpaid', PI='processing'
            const bankCompletedEvent = {
                id: 'evt_ach_completed_unpaid',
                type: 'checkout.session.completed',
                livemode: false,
                data: {
                    object: {
                        id: MOCK_SESSION_ID,
                        status: 'complete',
                        payment_status: 'unpaid',
                        payment_intent: MOCK_PI_ID,
                        payment_method_types: ['us_bank_account'],
                        amount_total: 30000,
                        currency: 'usd',
                        metadata: createdSessionParams.metadata,
                    },
                },
            };

            mockConstructEvent.mockReturnValueOnce(bankCompletedEvent);
            mockPaymentIntentsRetrieve.mockResolvedValueOnce({
                id: MOCK_PI_ID,
                status: 'processing',
                amount: 30000,
                currency: 'usd',
                payment_method: { id: 'pm_bank_1', type: 'us_bank_account' },
                metadata: {},
            });

            const res1 = await sendWebhookRequest(bankCompletedEvent);
            expect(res1.status).toBe(200);
            expect(res1.body.status).toBe(OrderStatus.PENDING_PAYMENT);
            expect(res1.body.emailStatus).toBe(EmailStatus.QUEUED);
            expect(res1.body.calendarStatus).toBe(CalendarStatus.NONE);

            const pendingOrder = getOrderById(createdOrder.orderId);
            expect(pendingOrder.status).toBe(OrderStatus.PENDING_PAYMENT);
            expect(pendingOrder.calendarStatus).toBe(CalendarStatus.NONE);

            // Critical rule: NO confirmation email and NO Calendar event while ACH is processing
            expect(mockSendConfirmationEmail).not.toHaveBeenCalled();
            expect(mockCreateCalendarEvent).not.toHaveBeenCalled();

            // Verify read-only session-status reports PENDING_PAYMENT and paymentMethodType='bank'
            const achStatusRes = await request(app)
                .get(`/api/stripe/session-status?session_id=${MOCK_SESSION_ID}`);
            expect(achStatusRes.status).toBe(200);
            expect(achStatusRes.body.status).toBe(OrderStatus.PENDING_PAYMENT);
            expect(achStatusRes.body.paymentMethodType).toBe('bank');
            expect(achStatusRes.body.calendarStatus).toBe(CalendarStatus.NONE);

            // Step B: 2–4 business days later, checkout.session.async_payment_succeeded arrives with payment_status='paid'
            const asyncSucceededEvent = {
                id: 'evt_ach_async_succeeded',
                type: 'checkout.session.async_payment_succeeded',
                livemode: false,
                data: {
                    object: {
                        id: MOCK_SESSION_ID,
                        status: 'complete',
                        payment_status: 'paid',
                        payment_intent: MOCK_PI_ID,
                        amount_total: 30000,
                        currency: 'usd',
                        metadata: createdSessionParams.metadata,
                    },
                },
            };

            mockConstructEvent.mockReturnValueOnce(asyncSucceededEvent);
            mockPaymentIntentsRetrieve.mockResolvedValueOnce({
                id: MOCK_PI_ID,
                status: 'succeeded',
                amount: 30000,
                currency: 'usd',
                payment_method: { id: 'pm_bank_1', type: 'us_bank_account' },
                metadata: {},
            });

            const res2 = await sendWebhookRequest(asyncSucceededEvent);
            expect(res2.status).toBe(200);
            expect(res2.body.status).toBe(OrderStatus.PAID);

            const paidOrder = getOrderById(createdOrder.orderId);
            expect(paidOrder.status).toBe(OrderStatus.PAID);
            expect(paidOrder.emailJob.status).toBe(EmailStatus.SENT);
            expect(paidOrder.calendarStatus).toBe(CalendarStatus.CREATED);

            // Fulfillment triggered exactly once on ACH settlement
            expect(mockSendConfirmationEmail).toHaveBeenCalledTimes(1);
            expect(mockSendConfirmationEmail).toHaveBeenCalledWith(
                expect.objectContaining({
                    clientName:    VALID_REQUEST_BODY.clientName,
                    clientEmail:   VALID_REQUEST_BODY.clientEmail,
                    paymentStatus: 'Paid',
                })
            );
            expect(mockCreateCalendarEvent).toHaveBeenCalledTimes(1);
        });

        // Scenario 7: Valid webhook received twice
        it('Scenario 7: Duplicate webhook delivery updates order once and sends only ONE confirmation email', async () => {
            mockSessionsCreate.mockResolvedValueOnce({ id: MOCK_SESSION_ID, url: MOCK_CHECKOUT_URL });
            await request(app).post('/create-checkout-session').send(VALID_REQUEST_BODY);
            const createdOrder = getOrderBySessionId(MOCK_SESSION_ID);

            const sessionPayload = {
                id: MOCK_SESSION_ID,
                payment_status: 'paid',
                amount_total: 30000,
                currency: 'usd',
                metadata: {
                    orderId:     createdOrder.orderId,
                    clientName:  VALID_REQUEST_BODY.clientName,
                    clientEmail: VALID_REQUEST_BODY.clientEmail,
                    clientPhone: VALID_REQUEST_BODY.clientPhone,
                    serviceName: VALID_REQUEST_BODY.serviceName,
                    date:        VALID_REQUEST_BODY.date,
                    time:        VALID_REQUEST_BODY.time,
                },
            };

            // Delivery 1 (evt_dup_1)
            const event1 = { id: 'evt_dup_1', type: 'checkout.session.completed', livemode: false, data: { object: sessionPayload } };
            mockConstructEvent.mockReturnValueOnce(event1);
            await sendWebhookRequest(event1);

            // Delivery 2 (exact same event ID re-delivered by Stripe)
            mockConstructEvent.mockReturnValueOnce(event1);
            const dupRes1 = await sendWebhookRequest(event1);
            expect(dupRes1.status).toBe(200);
            expect(dupRes1.body.duplicate).toBe(true);

            // Delivery 3 (different event ID e.g. async_payment_succeeded for same session)
            const event2 = { id: 'evt_dup_2', type: 'checkout.session.async_payment_succeeded', livemode: false, data: { object: sessionPayload } };
            mockConstructEvent.mockReturnValueOnce(event2);
            const dupRes2 = await sendWebhookRequest(event2);
            expect(dupRes2.status).toBe(200);
            expect(dupRes2.body.duplicate).toBe(true);

            expect(mockCreateCalendarEvent).toHaveBeenCalledTimes(1);
            expect(mockSendConfirmationEmail).toHaveBeenCalledTimes(1);
        });

        // Scenario 8: Invalid webhook signature
        it('Scenario 8: Invalid webhook signature is rejected with HTTP 400 and causes zero state changes or emails', async () => {
            mockSessionsCreate.mockResolvedValueOnce({ id: MOCK_SESSION_ID, url: MOCK_CHECKOUT_URL });
            await request(app).post('/create-checkout-session').send(VALID_REQUEST_BODY);

            mockConstructEvent.mockImplementationOnce(() => {
                throw new Error('No signatures found matching the expected signature for payload');
            });

            const res = await sendWebhookRequest({ id: 'evt_forged' }, 't=123,v1=bad_signature');
            expect(res.status).toBe(400);
            expect(res.text).toContain('Webhook Error:');

            const order = getOrderBySessionId(MOCK_SESSION_ID);
            expect(order.status).toBe(OrderStatus.PENDING_PAYMENT);
            expect(mockSendConfirmationEmail).not.toHaveBeenCalled();
            expect(mockCreateCalendarEvent).not.toHaveBeenCalled();
        });

        // Scenario 9: Webhook received out of order
        it('Scenario 9: Out-of-order failure, expiration, or unpaid webhooks CANNOT downgrade an already PAID order', async () => {
            mockSessionsCreate.mockResolvedValueOnce({ id: MOCK_SESSION_ID, url: MOCK_CHECKOUT_URL });
            await request(app).post('/create-checkout-session').send(VALID_REQUEST_BODY);
            const createdOrder = getOrderBySessionId(MOCK_SESSION_ID);

            const paidEvent = {
                id: 'evt_paid_first',
                type: 'checkout.session.async_payment_succeeded',
                livemode: false,
                data: {
                    object: {
                        id: MOCK_SESSION_ID,
                        payment_status: 'paid',
                        amount_total: 30000,
                        currency: 'usd',
                        metadata: {
                            orderId:     createdOrder.orderId,
                            clientName:  VALID_REQUEST_BODY.clientName,
                            clientEmail: VALID_REQUEST_BODY.clientEmail,
                            clientPhone: VALID_REQUEST_BODY.clientPhone,
                            serviceName: VALID_REQUEST_BODY.serviceName,
                            date:        VALID_REQUEST_BODY.date,
                            time:        VALID_REQUEST_BODY.time,
                        },
                    },
                },
            };

            mockConstructEvent.mockReturnValueOnce(paidEvent);
            await sendWebhookRequest(paidEvent);
            expect(getOrderById(createdOrder.orderId).status).toBe(OrderStatus.PAID);

            // Out-of-order delayed checkout.session.completed (unpaid) arrives late
            const lateUnpaidEvent = {
                id: 'evt_late_unpaid',
                type: 'checkout.session.completed',
                livemode: false,
                data: {
                    object: {
                        id: MOCK_SESSION_ID,
                        payment_status: 'unpaid',
                        amount_total: 30000,
                        currency: 'usd',
                        metadata: { orderId: createdOrder.orderId },
                    },
                },
            };
            mockConstructEvent.mockReturnValueOnce(lateUnpaidEvent);
            await sendWebhookRequest(lateUnpaidEvent);
            expect(getOrderById(createdOrder.orderId).status).toBe(OrderStatus.PAID);

            // Out-of-order async_payment_failed arrives late
            const lateFailedEvent = {
                id: 'evt_late_failed',
                type: 'checkout.session.async_payment_failed',
                livemode: false,
                data: {
                    object: {
                        id: MOCK_SESSION_ID,
                        payment_status: 'unpaid',
                        metadata: { orderId: createdOrder.orderId },
                    },
                },
            };
            mockConstructEvent.mockReturnValueOnce(lateFailedEvent);
            await sendWebhookRequest(lateFailedEvent);
            expect(getOrderById(createdOrder.orderId).status).toBe(OrderStatus.PAID);

            // Out-of-order expired event arrives late
            const lateExpiredEvent = {
                id: 'evt_late_expired',
                type: 'checkout.session.expired',
                livemode: false,
                data: {
                    object: {
                        id: MOCK_SESSION_ID,
                        payment_status: 'unpaid',
                        metadata: { orderId: createdOrder.orderId },
                    },
                },
            };
            mockConstructEvent.mockReturnValueOnce(lateExpiredEvent);
            await sendWebhookRequest(lateExpiredEvent);
            expect(getOrderById(createdOrder.orderId).status).toBe(OrderStatus.PAID);
            expect(mockSendConfirmationEmail).toHaveBeenCalledTimes(1);
        });

        // Scenario 10: Webhook arrives after customer closes browser
        it('Scenario 10: Webhook arriving after customer closes browser updates order to PAID and sends email without any frontend callback', async () => {
            // Simulate a webhook arriving even if the server restarted or browser closed immediately
            const standaloneSessionId = 'cs_test_closed_browser_999';
            const standaloneEvent = {
                id: 'evt_closed_browser',
                type: 'checkout.session.completed',
                livemode: false,
                data: {
                    object: {
                        id: standaloneSessionId,
                        payment_status: 'paid',
                        amount_total: 15000,
                        currency: 'usd',
                        metadata: {
                            clientName:    'Alice Smith',
                            clientEmail:   'alice@example.com',
                            clientPhone:   '714-555-9999',
                            clientAddress: 'In-Studio',
                            serviceName:   'Deluxe Makeup Only',
                            date:          '2026-11-20',
                            time:          '14:00',
                        },
                    },
                },
            };

            mockConstructEvent.mockReturnValueOnce(standaloneEvent);
            const res = await sendWebhookRequest(standaloneEvent);
            expect(res.status).toBe(200);

            const order = getOrderBySessionId(standaloneSessionId);
            expect(order).not.toBeNull();
            expect(order.status).toBe(OrderStatus.PAID);
            expect(order.emailJob.status).toBe(EmailStatus.SENT);
            expect(mockSendConfirmationEmail).toHaveBeenCalledTimes(1);
        });

        // Scenario 11: Database transaction fails
        it('Scenario 11: Database transaction failure returns HTTP 500, leaves no partial PAID state, and sends NO email', async () => {
            mockSessionsCreate.mockResolvedValueOnce({ id: MOCK_SESSION_ID, url: MOCK_CHECKOUT_URL });
            await request(app).post('/create-checkout-session').send(VALID_REQUEST_BODY);
            const createdOrder = getOrderBySessionId(MOCK_SESSION_ID);

            setSimulatedDbFailureForTests(true);

            const paidEvent = {
                id: 'evt_db_fail_1',
                type: 'checkout.session.completed',
                livemode: false,
                data: {
                    object: {
                        id: MOCK_SESSION_ID,
                        payment_status: 'paid',
                        amount_total: 30000,
                        currency: 'usd',
                        metadata: {
                            orderId:     createdOrder.orderId,
                            clientName:  VALID_REQUEST_BODY.clientName,
                            clientEmail: VALID_REQUEST_BODY.clientEmail,
                            clientPhone: VALID_REQUEST_BODY.clientPhone,
                            serviceName: VALID_REQUEST_BODY.serviceName,
                            date:        VALID_REQUEST_BODY.date,
                            time:        VALID_REQUEST_BODY.time,
                        },
                    },
                },
            };

            mockConstructEvent.mockReturnValueOnce(paidEvent);
            const res = await sendWebhookRequest(paidEvent);

            expect(res.status).toBe(500);
            const orderAfterFail = getOrderById(createdOrder.orderId);
            expect(orderAfterFail.status).toBe(OrderStatus.PENDING_PAYMENT);
            expect(orderAfterFail.emailJob.status).toBe(EmailStatus.NONE);
            expect(mockSendConfirmationEmail).not.toHaveBeenCalled();

            // When DB recovers and Stripe retries the same webhook, it succeeds cleanly
            setSimulatedDbFailureForTests(false);
            mockConstructEvent.mockReturnValueOnce(paidEvent);
            const retryRes = await sendWebhookRequest(paidEvent);
            expect(retryRes.status).toBe(200);
            expect(getOrderById(createdOrder.orderId).status).toBe(OrderStatus.PAID);
            expect(mockSendConfirmationEmail).toHaveBeenCalledTimes(1);
        });

        // Scenario 12: Email provider fails
        it('Scenario 12: Email provider failure keeps order PAID, records email FAILED, and allows safe retry without duplicating Calendar events', async () => {
            mockSessionsCreate.mockResolvedValueOnce({ id: MOCK_SESSION_ID, url: MOCK_CHECKOUT_URL });
            await request(app).post('/create-checkout-session').send(VALID_REQUEST_BODY);
            const createdOrder = getOrderBySessionId(MOCK_SESSION_ID);

            // Simulate Resend outage on initial webhook processing
            mockSendConfirmationEmail.mockRejectedValueOnce(new Error('Resend API 503 Service Unavailable'));

            const paidEvent = {
                id: 'evt_email_fail_1',
                type: 'checkout.session.completed',
                livemode: false,
                data: {
                    object: {
                        id: MOCK_SESSION_ID,
                        payment_status: 'paid',
                        amount_total: 30000,
                        currency: 'usd',
                        metadata: {
                            orderId:     createdOrder.orderId,
                            clientName:  VALID_REQUEST_BODY.clientName,
                            clientEmail: VALID_REQUEST_BODY.clientEmail,
                            clientPhone: VALID_REQUEST_BODY.clientPhone,
                            serviceName: VALID_REQUEST_BODY.serviceName,
                            date:        VALID_REQUEST_BODY.date,
                            time:        VALID_REQUEST_BODY.time,
                        },
                    },
                },
            };

            mockConstructEvent.mockReturnValueOnce(paidEvent);
            const res = await sendWebhookRequest(paidEvent);
            expect(res.status).toBe(200);

            // Payment MUST remain PAID even though email failed
            const orderAfterEmailFail = getOrderById(createdOrder.orderId);
            expect(orderAfterEmailFail.status).toBe(OrderStatus.PAID);
            expect(orderAfterEmailFail.calendarStatus).toBe(CalendarStatus.CREATED);
            expect(orderAfterEmailFail.emailJob.status).toBe(EmailStatus.FAILED);
            expect(orderAfterEmailFail.emailJob.attempts).toBe(1);
            expect(mockCreateCalendarEvent).toHaveBeenCalledTimes(1);

            // Now retry the failed email via POST /api/stripe/retry-email
            mockSendConfirmationEmail.mockResolvedValueOnce({ id: 'email_recovered_1' });
            const retryRes = await request(app)
                .post('/api/stripe/retry-email')
                .send({ orderId: createdOrder.orderId });

            expect(retryRes.status).toBe(200);
            expect(retryRes.body.emailStatus).toBe(EmailStatus.SENT);

            const orderAfterRetry = getOrderById(createdOrder.orderId);
            expect(orderAfterRetry.status).toBe(OrderStatus.PAID);
            expect(orderAfterRetry.emailJob.status).toBe(EmailStatus.SENT);
            expect(orderAfterRetry.emailJob.attempts).toBe(2);

            // Calendar event was NOT duplicated during the email retry!
            expect(mockCreateCalendarEvent).toHaveBeenCalledTimes(1);
            expect(mockSendConfirmationEmail).toHaveBeenCalledTimes(2);
        });

        // Scenario 13: Concurrent identical webhook events
        it('Scenario 13: Concurrent identical webhook deliveries produce no duplicate side effects', async () => {
            mockSessionsCreate.mockResolvedValueOnce({ id: MOCK_SESSION_ID, url: MOCK_CHECKOUT_URL });
            await request(app).post('/create-checkout-session').send(VALID_REQUEST_BODY);
            const createdOrder = getOrderBySessionId(MOCK_SESSION_ID);

            // Add a small async delay to calendar creation so both requests overlap in-flight
            mockCreateCalendarEvent.mockImplementationOnce(
                () => new Promise(resolve => setTimeout(resolve, 40))
            );

            const concurrentEvent = {
                id: 'evt_concurrent_1',
                type: 'checkout.session.completed',
                livemode: false,
                data: {
                    object: {
                        id: MOCK_SESSION_ID,
                        payment_status: 'paid',
                        amount_total: 30000,
                        currency: 'usd',
                        metadata: {
                            orderId:     createdOrder.orderId,
                            clientName:  VALID_REQUEST_BODY.clientName,
                            clientEmail: VALID_REQUEST_BODY.clientEmail,
                            clientPhone: VALID_REQUEST_BODY.clientPhone,
                            serviceName: VALID_REQUEST_BODY.serviceName,
                            date:        VALID_REQUEST_BODY.date,
                            time:        VALID_REQUEST_BODY.time,
                        },
                    },
                },
            };

            mockConstructEvent.mockReturnValue(concurrentEvent);

            const [resA, resB] = await Promise.all([
                sendWebhookRequest(concurrentEvent),
                sendWebhookRequest(concurrentEvent),
            ]);

            expect(resA.status).toBe(200);
            expect(resB.status).toBe(200);
            expect(mockCreateCalendarEvent).toHaveBeenCalledTimes(1);
            expect(mockSendConfirmationEmail).toHaveBeenCalledTimes(1);
        });

        // Scenario 14: Payment amount mismatch
        it('Scenario 14: Payment amount mismatch is rejected (HTTP 400), order is NOT marked PAID, and NO confirmation email is sent', async () => {
            mockSessionsCreate.mockResolvedValueOnce({ id: MOCK_SESSION_ID, url: MOCK_CHECKOUT_URL });
            await request(app).post('/create-checkout-session').send(VALID_REQUEST_BODY);
            const createdOrder = getOrderBySessionId(MOCK_SESSION_ID);

            // Expected amount is 30000 cents ($300), but webhook reports 500 cents ($5)
            const mismatchedEvent = {
                id: 'evt_mismatch_1',
                type: 'checkout.session.completed',
                livemode: false,
                data: {
                    object: {
                        id: MOCK_SESSION_ID,
                        payment_status: 'paid',
                        amount_total: 500,
                        currency: 'usd',
                        metadata: {
                            orderId:     createdOrder.orderId,
                            clientName:  VALID_REQUEST_BODY.clientName,
                            clientEmail: VALID_REQUEST_BODY.clientEmail,
                            clientPhone: VALID_REQUEST_BODY.clientPhone,
                            serviceName: VALID_REQUEST_BODY.serviceName,
                            date:        VALID_REQUEST_BODY.date,
                            time:        VALID_REQUEST_BODY.time,
                        },
                    },
                },
            };

            mockConstructEvent.mockReturnValueOnce(mismatchedEvent);
            const res = await sendWebhookRequest(mismatchedEvent);

            expect(res.status).toBe(400);
            expect(res.body.error).toMatch(/Amount mismatch/i);

            const orderAfterMismatch = getOrderById(createdOrder.orderId);
            expect(orderAfterMismatch.status).toBe(OrderStatus.PENDING_PAYMENT);
            expect(orderAfterMismatch.mismatchAlert).toMatch(/Amount mismatch/i);
            expect(mockSendConfirmationEmail).not.toHaveBeenCalled();
            expect(mockCreateCalendarEvent).not.toHaveBeenCalled();
        });

        // Bonus Security Scenario: Unauthenticated POST /api/calendar/create-event
        it('Rejects unverified public calls to POST /api/calendar/create-event with HTTP 403', async () => {
            const res = await request(app)
                .post('/api/calendar/create-event')
                .send({
                    clientName:  'Jane Doe',
                    clientEmail: 'jane@example.com',
                    clientPhone: '714-555-0123',
                    serviceName: 'Bridal Makeup',
                    date:        '2026-12-15',
                    time:        '10:00',
                });

            expect(res.status).toBe(403);
            expect(mockCreateCalendarEvent).not.toHaveBeenCalled();
        });
    });

    // =========================================================================
    // PART 3: Bank Account (ACH) Immediate Confirmation & Verification Workflow
    // =========================================================================

    describe('Bank Account (ACH) Immediate Confirmation & Verification Workflow', () => {
        const MOCK_PI_ID = 'pi_test_bank_ach_001';

        const createBankOrder = async (sessionId = MOCK_SESSION_ID) => {
            mockSessionsCreate.mockResolvedValueOnce({ id: sessionId, url: MOCK_CHECKOUT_URL });
            await request(app).post('/create-checkout-session').send({
                ...VALID_REQUEST_BODY,
                paymentMethodType: 'bank',
            });
            const order = getOrderBySessionId(sessionId);
            const [sessionParams] = mockSessionsCreate.mock.calls[mockSessionsCreate.mock.calls.length - 1];
            return { order, metadata: sessionParams.metadata };
        };

        const makeBankCompletedEvent = ({
            eventId = 'evt_bank_completed_1',
            sessionId = MOCK_SESSION_ID,
            status = 'complete',
            paymentStatus = 'unpaid',
            paymentIntent = MOCK_PI_ID,
            amountTotal = 30000,
            currency = 'usd',
            metadata = {},
        }) => ({
            id: eventId,
            type: 'checkout.session.completed',
            livemode: false,
            data: {
                object: {
                    id: sessionId,
                    status,
                    payment_status: paymentStatus,
                    payment_intent: paymentIntent,
                    payment_method_types: ['us_bank_account'],
                    amount_total: amountTotal,
                    currency,
                    metadata,
                },
            },
        });

        it('Card and Apple Pay payments retain existing behavior (no paymentStatus label passed to email)', async () => {
            mockSessionsCreate.mockResolvedValueOnce({ id: MOCK_SESSION_ID, url: MOCK_CHECKOUT_URL });
            await request(app).post('/create-checkout-session').send({
                ...VALID_REQUEST_BODY,
                paymentMethodType: 'card',
            });
            const createdOrder = getOrderBySessionId(MOCK_SESSION_ID);

            const applePayEvent = {
                id: 'evt_apple_pay_1',
                type: 'checkout.session.completed',
                livemode: false,
                data: {
                    object: {
                        id: MOCK_SESSION_ID,
                        status: 'complete',
                        payment_status: 'paid',
                        payment_method_types: ['card'],
                        amount_total: 30000,
                        currency: 'usd',
                        metadata: {
                            orderId:       createdOrder.orderId,
                            clientName:    VALID_REQUEST_BODY.clientName,
                            clientEmail:   VALID_REQUEST_BODY.clientEmail,
                            clientPhone:   VALID_REQUEST_BODY.clientPhone,
                            clientAddress: VALID_REQUEST_BODY.clientAddress,
                            serviceName:   VALID_REQUEST_BODY.serviceName,
                            date:          VALID_REQUEST_BODY.date,
                            time:          VALID_REQUEST_BODY.time,
                        },
                    },
                },
            };

            mockConstructEvent.mockReturnValueOnce(applePayEvent);
            const res = await sendWebhookRequest(applePayEvent);

            expect(res.status).toBe(200);
            expect(getOrderById(createdOrder.orderId).status).toBe(OrderStatus.PAID);
            expect(mockCreateCalendarEvent).toHaveBeenCalledTimes(1);
            expect(mockSendConfirmationEmail).toHaveBeenCalledTimes(1);
            // Card / Apple Pay must NOT pass paymentStatus so email remains untouched
            expect(mockSendConfirmationEmail.mock.calls[0][0].paymentStatus).toBeUndefined();
            // Card flow does not call paymentIntents.retrieve
            expect(mockPaymentIntentsRetrieve).not.toHaveBeenCalled();
        });

        it('Unpaid Bank Checkout does NOT trigger email or Calendar even when PaymentIntent is already succeeded (waits for async_payment_succeeded)', async () => {
            const { order, metadata } = await createBankOrder();

            const event = makeBankCompletedEvent({ metadata });
            mockConstructEvent.mockReturnValueOnce(event);
            mockPaymentIntentsRetrieve.mockResolvedValueOnce({
                id: MOCK_PI_ID,
                status: 'succeeded',
                amount: 30000,
                currency: 'usd',
                payment_method: { id: 'pm_bank_1', type: 'us_bank_account' },
                metadata: {},
            });

            const res = await sendWebhookRequest(event);
            expect(res.status).toBe(200);
            expect(res.body.status).toBe(OrderStatus.PENDING_PAYMENT);
            expect(getOrderById(order.orderId).status).toBe(OrderStatus.PENDING_PAYMENT);
            expect(mockSendConfirmationEmail).not.toHaveBeenCalled();
            expect(mockCreateCalendarEvent).not.toHaveBeenCalled();
        });

        it('Rejects invalid Bank Checkouts (non-complete status, missing PI, non-processing PI, wrong payment method, untrusted session) with zero emails and zero Calendar events', async () => {
            const { order, metadata } = await createBankOrder();

            // 1. Checkout status !== 'complete'
            const openEvent = makeBankCompletedEvent({ eventId: 'evt_inv_1', status: 'open', metadata });
            mockConstructEvent.mockReturnValueOnce(openEvent);
            const res1 = await sendWebhookRequest(openEvent);
            expect(res1.status).toBe(400);

            // 2. Missing payment_intent
            const noPiEvent = makeBankCompletedEvent({ eventId: 'evt_inv_2', paymentIntent: null, metadata });
            mockConstructEvent.mockReturnValueOnce(noPiEvent);
            const res2 = await sendWebhookRequest(noPiEvent);
            expect(res2.status).toBe(400);

            // 3. PaymentIntent status is 'requires_payment_method' (not processing/succeeded)
            const badPiStatusEvent = makeBankCompletedEvent({ eventId: 'evt_inv_3', metadata });
            mockConstructEvent.mockReturnValueOnce(badPiStatusEvent);
            mockPaymentIntentsRetrieve.mockResolvedValueOnce({
                id: MOCK_PI_ID,
                status: 'requires_payment_method',
                amount: 30000,
                currency: 'usd',
                payment_method: { id: 'pm_bank_1', type: 'us_bank_account' },
                metadata: {},
            });
            const res3 = await sendWebhookRequest(badPiStatusEvent);
            expect(res3.status).toBe(400);

            // 4. Actual payment method is 'card' instead of 'us_bank_account'
            const wrongMethodEvent = makeBankCompletedEvent({ eventId: 'evt_inv_4', metadata });
            mockConstructEvent.mockReturnValueOnce(wrongMethodEvent);
            mockPaymentIntentsRetrieve.mockResolvedValueOnce({
                id: MOCK_PI_ID,
                status: 'processing',
                amount: 30000,
                currency: 'usd',
                payment_method: { id: 'pm_card_1', type: 'card' },
                metadata: {},
            });
            const res4 = await sendWebhookRequest(wrongMethodEvent);
            expect(res4.status).toBe(400);

            // 5. Arbitrary unpaid Checkout Session NOT created by our backend
            const forgedEvent = makeBankCompletedEvent({
                eventId: 'evt_inv_5',
                sessionId: 'cs_test_untrusted_forged',
                metadata: {
                    orderId: 'ord_forged_999',
                    clientName: 'Attacker',
                    clientEmail: 'attacker@example.com',
                },
            });
            mockConstructEvent.mockReturnValueOnce(forgedEvent);
            mockPaymentIntentsRetrieve.mockResolvedValueOnce({
                id: MOCK_PI_ID,
                status: 'processing',
                amount: 30000,
                currency: 'usd',
                payment_method: { id: 'pm_bank_1', type: 'us_bank_account' },
                metadata: {},
            });
            const res5 = await sendWebhookRequest(forgedEvent);
            expect(res5.status).toBe(400);

            expect(getOrderById(order.orderId).status).toBe(OrderStatus.PENDING_PAYMENT);
            expect(mockSendConfirmationEmail).not.toHaveBeenCalled();
            expect(mockCreateCalendarEvent).not.toHaveBeenCalled();
        });

        it('Rejects Bank Checkout on amount or currency mismatch (session or PaymentIntent) with zero fulfillment', async () => {
            const { order, metadata } = await createBankOrder();

            // 1. Session amount mismatch
            const badSessionAmt = makeBankCompletedEvent({ eventId: 'evt_amt_1', amountTotal: 100, metadata });
            mockConstructEvent.mockReturnValueOnce(badSessionAmt);
            mockPaymentIntentsRetrieve.mockResolvedValueOnce({
                id: MOCK_PI_ID,
                status: 'processing',
                amount: 30000,
                currency: 'usd',
                payment_method: { id: 'pm_bank_1', type: 'us_bank_account' },
                metadata: {},
            });
            expect((await sendWebhookRequest(badSessionAmt)).status).toBe(400);

            // 2. PaymentIntent amount mismatch
            const badPiAmt = makeBankCompletedEvent({ eventId: 'evt_amt_2', amountTotal: 30000, metadata });
            mockConstructEvent.mockReturnValueOnce(badPiAmt);
            mockPaymentIntentsRetrieve.mockResolvedValueOnce({
                id: MOCK_PI_ID,
                status: 'processing',
                amount: 500,
                currency: 'usd',
                payment_method: { id: 'pm_bank_1', type: 'us_bank_account' },
                metadata: {},
            });
            expect((await sendWebhookRequest(badPiAmt)).status).toBe(400);

            // 3. Currency mismatch
            const badCurr = makeBankCompletedEvent({ eventId: 'evt_curr_1', currency: 'eur', metadata });
            mockConstructEvent.mockReturnValueOnce(badCurr);
            mockPaymentIntentsRetrieve.mockResolvedValueOnce({
                id: MOCK_PI_ID,
                status: 'processing',
                amount: 30000,
                currency: 'eur',
                payment_method: { id: 'pm_bank_1', type: 'us_bank_account' },
                metadata: {},
            });
            expect((await sendWebhookRequest(badCurr)).status).toBe(400);

            expect(getOrderById(order.orderId).status).toBe(OrderStatus.PENDING_PAYMENT);
            expect(mockSendConfirmationEmail).not.toHaveBeenCalled();
            expect(mockCreateCalendarEvent).not.toHaveBeenCalled();
        });

        it('Duplicate ACH async_payment_succeeded webhooks (same event ID and new event ID) do not duplicate email or Calendar event', async () => {
            const { order, metadata } = await createBankOrder();

            const pi = {
                id: MOCK_PI_ID,
                status: 'succeeded',
                amount: 30000,
                currency: 'usd',
                payment_method: { id: 'pm_bank_1', type: 'us_bank_account' },
                metadata: {},
            };

            const makeAsyncSucceeded = (eventId) => ({
                id: eventId,
                type: 'checkout.session.async_payment_succeeded',
                livemode: false,
                data: {
                    object: {
                        id: MOCK_SESSION_ID,
                        status: 'complete',
                        payment_status: 'paid',
                        payment_intent: MOCK_PI_ID,
                        amount_total: 30000,
                        currency: 'usd',
                        metadata,
                    },
                },
            });

            const event1 = makeAsyncSucceeded('evt_ach_dup_1');
            mockConstructEvent.mockReturnValueOnce(event1);
            mockPaymentIntentsRetrieve.mockResolvedValueOnce(pi);
            expect((await sendWebhookRequest(event1)).status).toBe(200);
            expect(getOrderById(order.orderId).status).toBe(OrderStatus.PAID);

            // Same event ID redelivered
            mockConstructEvent.mockReturnValueOnce(event1);
            const dup1 = await sendWebhookRequest(event1);
            expect(dup1.status).toBe(200);
            expect(dup1.body.duplicate).toBe(true);

            // Manual replay with different event ID
            const event2 = makeAsyncSucceeded('evt_ach_dup_2');
            mockConstructEvent.mockReturnValueOnce(event2);
            mockPaymentIntentsRetrieve.mockResolvedValueOnce({
                ...pi,
                metadata: { lecharme_email_status: 'SENT', lecharme_calendar_status: 'CREATED' },
            });
            const dup2 = await sendWebhookRequest(event2);
            expect(dup2.status).toBe(200);
            expect(dup2.body.duplicate).toBe(true);

            expect(mockSendConfirmationEmail).toHaveBeenCalledTimes(1);
            expect(mockCreateCalendarEvent).toHaveBeenCalledTimes(1);
        });

        it('ACH async_payment_failed after processing transitions order to PAYMENT_FAILED with NO email and NO Calendar event', async () => {
            const { order, metadata } = await createBankOrder();

            // Step 1: checkout.session.completed (processing) -> PENDING_PAYMENT, no email, no Calendar
            const completedEvent = makeBankCompletedEvent({ eventId: 'evt_failflow_1', metadata });
            mockConstructEvent.mockReturnValueOnce(completedEvent);
            mockPaymentIntentsRetrieve.mockResolvedValueOnce({
                id: MOCK_PI_ID,
                status: 'processing',
                amount: 30000,
                currency: 'usd',
                payment_method: { id: 'pm_bank_1', type: 'us_bank_account' },
                metadata: {},
            });
            expect((await sendWebhookRequest(completedEvent)).status).toBe(200);
            expect(mockSendConfirmationEmail).not.toHaveBeenCalled();
            expect(mockCreateCalendarEvent).not.toHaveBeenCalled();

            // Step 2: ACH later fails -> PAYMENT_FAILED, no email, no Calendar
            const failedEvent = {
                id: 'evt_failflow_2',
                type: 'checkout.session.async_payment_failed',
                livemode: false,
                data: {
                    object: {
                        id: MOCK_SESSION_ID,
                        status: 'complete',
                        payment_status: 'unpaid',
                        payment_intent: MOCK_PI_ID,
                        amount_total: 30000,
                        currency: 'usd',
                        metadata,
                    },
                },
            };
            mockConstructEvent.mockReturnValueOnce(failedEvent);
            const failRes = await sendWebhookRequest(failedEvent);
            expect(failRes.status).toBe(200);

            const failedOrder = getOrderById(order.orderId);
            expect(failedOrder.status).toBe(OrderStatus.PAYMENT_FAILED);
            expect(failedOrder.calendarStatus).toBe(CalendarStatus.NONE);
            expect(mockSendConfirmationEmail).not.toHaveBeenCalled();
            expect(mockCreateCalendarEvent).not.toHaveBeenCalled();
            expect(mockSendPaymentFailedEmail).toHaveBeenCalledTimes(1);
            expect(mockSendPaymentFailedEmail).toHaveBeenCalledWith(
                expect.objectContaining({
                    orderId:     order.orderId,
                    sessionId:   MOCK_SESSION_ID,
                    clientEmail: VALID_REQUEST_BODY.clientEmail,
                })
            );

            // Replayed failure event does NOT send duplicate failure notification email
            mockConstructEvent.mockReturnValueOnce(failedEvent);
            expect((await sendWebhookRequest(failedEvent)).status).toBe(200);
            expect(mockSendPaymentFailedEmail).toHaveBeenCalledTimes(1);
        });

        it('payment_intent.payment_failed logs only and does NOT create orphan orders or modify Checkout order state', async () => {
            const { order } = await createBankOrder();

            const piFailedEvent = {
                id: 'evt_pi_failed_only',
                type: 'payment_intent.payment_failed',
                livemode: false,
                data: {
                    object: {
                        id: 'pi_unrelated_123',
                        status: 'requires_payment_method',
                        amount: 30000,
                        currency: 'usd',
                        metadata: {},
                    },
                },
            };
            mockConstructEvent.mockReturnValueOnce(piFailedEvent);
            const res = await sendWebhookRequest(piFailedEvent);
            expect(res.status).toBe(200);

            // Original order remains untouched; no orphan order created for pi_unrelated_123
            expect(getOrderById(order.orderId).status).toBe(OrderStatus.PENDING_PAYMENT);
            expect(getOrderBySessionId('pi_unrelated_123')).toBeNull();
            expect(mockSendConfirmationEmail).not.toHaveBeenCalled();
            expect(mockCreateCalendarEvent).not.toHaveBeenCalled();
        });

        it('Email failure after ACH PAID keeps order PAID, creates Calendar event, and allows safe retry of ONLY email', async () => {
            const { order, metadata } = await createBankOrder();

            mockSendConfirmationEmail.mockRejectedValueOnce(new Error('Resend 503 outage'));

            const asyncSucceeded = {
                id: 'evt_email_err_after_paid',
                type: 'checkout.session.async_payment_succeeded',
                livemode: false,
                data: {
                    object: {
                        id: MOCK_SESSION_ID,
                        status: 'complete',
                        payment_status: 'paid',
                        payment_intent: MOCK_PI_ID,
                        amount_total: 30000,
                        currency: 'usd',
                        metadata,
                    },
                },
            };
            mockConstructEvent.mockReturnValueOnce(asyncSucceeded);
            mockPaymentIntentsRetrieve.mockResolvedValueOnce({
                id: MOCK_PI_ID,
                status: 'succeeded',
                amount: 30000,
                currency: 'usd',
                payment_method: { id: 'pm_bank_1', type: 'us_bank_account' },
                metadata: {},
            });

            const res1 = await sendWebhookRequest(asyncSucceeded);
            expect(res1.status).toBe(200);
            expect(res1.body.status).toBe(OrderStatus.PAID);
            expect(res1.body.emailStatus).toBe(EmailStatus.FAILED);
            expect(res1.body.calendarStatus).toBe(CalendarStatus.CREATED);

            expect(getOrderById(order.orderId).status).toBe(OrderStatus.PAID);
            expect(mockCreateCalendarEvent).toHaveBeenCalledTimes(1);
            expect(mockSendConfirmationEmail).toHaveBeenCalledTimes(1);

            // Retry via POST /api/stripe/retry-email: only email runs, Calendar NOT duplicated
            mockSendConfirmationEmail.mockResolvedValueOnce({ id: 'email_recovered' });
            const retryRes = await request(app)
                .post('/api/stripe/retry-email')
                .send({ orderId: order.orderId });

            expect(retryRes.status).toBe(200);
            expect(retryRes.body.status).toBe(OrderStatus.PAID);
            expect(retryRes.body.emailStatus).toBe(EmailStatus.SENT);
            expect(retryRes.body.calendarStatus).toBe(CalendarStatus.CREATED);
            expect(mockCreateCalendarEvent).toHaveBeenCalledTimes(1);
            expect(mockSendConfirmationEmail).toHaveBeenCalledTimes(2);
        });

        it('Calendar failure after ACH PAID keeps order PAID, sends email, and allows safe retry of ONLY Calendar without duplicating email', async () => {
            const { order, metadata } = await createBankOrder();

            mockCreateCalendarEvent.mockRejectedValueOnce(new Error('Google Calendar 503 outage'));

            const asyncSucceeded = {
                id: 'evt_cal_err_after_paid',
                type: 'checkout.session.async_payment_succeeded',
                livemode: false,
                data: {
                    object: {
                        id: MOCK_SESSION_ID,
                        status: 'complete',
                        payment_status: 'paid',
                        payment_intent: MOCK_PI_ID,
                        amount_total: 30000,
                        currency: 'usd',
                        metadata,
                    },
                },
            };
            mockConstructEvent.mockReturnValueOnce(asyncSucceeded);
            mockPaymentIntentsRetrieve.mockResolvedValueOnce({
                id: MOCK_PI_ID,
                status: 'succeeded',
                amount: 30000,
                currency: 'usd',
                payment_method: { id: 'pm_bank_1', type: 'us_bank_account' },
                metadata: {},
            });

            const res1 = await sendWebhookRequest(asyncSucceeded);
            expect(res1.status).toBe(200);
            expect(res1.body.status).toBe(OrderStatus.PAID);
            expect(res1.body.emailStatus).toBe(EmailStatus.SENT);
            expect(res1.body.calendarStatus).toBe(CalendarStatus.FAILED);
            expect(mockSendConfirmationEmail).toHaveBeenCalledTimes(1);
            expect(mockCreateCalendarEvent).toHaveBeenCalledTimes(1);

            // Retry via webhook replay: ONLY Calendar runs, email is NOT duplicated
            mockCreateCalendarEvent.mockResolvedValueOnce(undefined);
            mockConstructEvent.mockReturnValueOnce(asyncSucceeded);
            mockPaymentIntentsRetrieve.mockResolvedValueOnce({
                id: MOCK_PI_ID,
                status: 'succeeded',
                amount: 30000,
                currency: 'usd',
                payment_method: { id: 'pm_bank_1', type: 'us_bank_account' },
                metadata: { lecharme_email_status: 'SENT' },
            });

            const res2 = await sendWebhookRequest(asyncSucceeded);
            expect(res2.status).toBe(200);

            const finalOrder = getOrderById(order.orderId);
            expect(finalOrder.status).toBe(OrderStatus.PAID);
            expect(finalOrder.emailJob.status).toBe(EmailStatus.SENT);
            expect(finalOrder.calendarStatus).toBe(CalendarStatus.CREATED);
            expect(mockSendConfirmationEmail).toHaveBeenCalledTimes(1);
            expect(mockCreateCalendarEvent).toHaveBeenCalledTimes(2);
        });

        it('Concurrent checkout.session.completed and checkout.session.async_payment_succeeded serialize cleanly with PAID status and zero duplicates', async () => {
            const { order, metadata } = await createBankOrder();

            mockSendConfirmationEmail.mockImplementationOnce(
                () => new Promise(resolve => setTimeout(() => resolve({ id: 'e1' }), 35))
            );

            const completedEvent = makeBankCompletedEvent({ eventId: 'evt_conc_bank_1', metadata });
            const asyncSucceededEvent = {
                id: 'evt_conc_bank_2',
                type: 'checkout.session.async_payment_succeeded',
                livemode: false,
                data: {
                    object: {
                        id: MOCK_SESSION_ID,
                        status: 'complete',
                        payment_status: 'paid',
                        payment_intent: MOCK_PI_ID,
                        amount_total: 30000,
                        currency: 'usd',
                        metadata,
                    },
                },
            };

            mockConstructEvent
                .mockReturnValueOnce(completedEvent)
                .mockReturnValueOnce(asyncSucceededEvent);

            mockPaymentIntentsRetrieve
                .mockResolvedValueOnce({
                    id: MOCK_PI_ID,
                    status: 'processing',
                    amount: 30000,
                    currency: 'usd',
                    payment_method: { id: 'pm_bank_1', type: 'us_bank_account' },
                    metadata: {},
                })
                .mockResolvedValueOnce({
                    id: MOCK_PI_ID,
                    status: 'succeeded',
                    amount: 30000,
                    currency: 'usd',
                    payment_method: { id: 'pm_bank_1', type: 'us_bank_account' },
                    metadata: {},
                });

            const [resA, resB] = await Promise.all([
                sendWebhookRequest(completedEvent),
                sendWebhookRequest(asyncSucceededEvent),
            ]);

            expect(resA.status).toBe(200);
            expect(resB.status).toBe(200);

            const finalOrder = getOrderById(order.orderId);
            expect(finalOrder.status).toBe(OrderStatus.PAID);
            expect(mockSendConfirmationEmail).toHaveBeenCalledTimes(1);
            expect(mockCreateCalendarEvent).toHaveBeenCalledTimes(1);
        });

        it('Out-of-order async_payment_succeeded before completed sends Payment Status: Paid and late completed does NOT downgrade PAID or duplicate', async () => {
            const { order, metadata } = await createBankOrder();

            const asyncSucceededEvent = {
                id: 'evt_ooo_1',
                type: 'checkout.session.async_payment_succeeded',
                livemode: false,
                data: {
                    object: {
                        id: MOCK_SESSION_ID,
                        status: 'complete',
                        payment_status: 'paid',
                        payment_intent: MOCK_PI_ID,
                        amount_total: 30000,
                        currency: 'usd',
                        metadata,
                    },
                },
            };
            mockConstructEvent.mockReturnValueOnce(asyncSucceededEvent);
            mockPaymentIntentsRetrieve.mockResolvedValueOnce({
                id: MOCK_PI_ID,
                status: 'succeeded',
                amount: 30000,
                currency: 'usd',
                payment_method: { id: 'pm_bank_1', type: 'us_bank_account' },
                metadata: {},
            });

            const res1 = await sendWebhookRequest(asyncSucceededEvent);
            expect(res1.status).toBe(200);
            expect(getOrderById(order.orderId).status).toBe(OrderStatus.PAID);
            expect(mockSendConfirmationEmail).toHaveBeenCalledWith(
                expect.objectContaining({ paymentStatus: 'Paid' })
            );

            // Late checkout.session.completed (unpaid) arrives after PAID
            const lateCompleted = makeBankCompletedEvent({ eventId: 'evt_ooo_2', metadata });
            mockConstructEvent.mockReturnValueOnce(lateCompleted);
            const res2 = await sendWebhookRequest(lateCompleted);
            expect(res2.status).toBe(200);
            expect(res2.body.duplicate).toBe(true);
            expect(getOrderById(order.orderId).status).toBe(OrderStatus.PAID);
            expect(mockSendConfirmationEmail).toHaveBeenCalledTimes(1);
            expect(mockCreateCalendarEvent).toHaveBeenCalledTimes(1);
        });

        it('Out-of-order async_payment_failed before completed blocks late completed from sending email or creating Calendar event', async () => {
            const { order, metadata } = await createBankOrder();

            const failedEvent = {
                id: 'evt_ooo_fail_1',
                type: 'checkout.session.async_payment_failed',
                livemode: false,
                data: {
                    object: {
                        id: MOCK_SESSION_ID,
                        status: 'complete',
                        payment_status: 'unpaid',
                        payment_intent: MOCK_PI_ID,
                        amount_total: 30000,
                        currency: 'usd',
                        metadata,
                    },
                },
            };
            mockConstructEvent.mockReturnValueOnce(failedEvent);
            expect((await sendWebhookRequest(failedEvent)).status).toBe(200);
            expect(getOrderById(order.orderId).status).toBe(OrderStatus.PAYMENT_FAILED);

            const lateCompleted = makeBankCompletedEvent({ eventId: 'evt_ooo_fail_2', metadata });
            mockConstructEvent.mockReturnValueOnce(lateCompleted);
            mockPaymentIntentsRetrieve.mockResolvedValueOnce({
                id: MOCK_PI_ID,
                status: 'processing',
                amount: 30000,
                currency: 'usd',
                payment_method: { id: 'pm_bank_1', type: 'us_bank_account' },
                metadata: {},
            });
            const res2 = await sendWebhookRequest(lateCompleted);
            expect(res2.status).toBe(200);
            expect(getOrderById(order.orderId).status).toBe(OrderStatus.PAYMENT_FAILED);
            expect(mockSendConfirmationEmail).not.toHaveBeenCalled();
            expect(mockCreateCalendarEvent).not.toHaveBeenCalled();
        });

        it('Render server restart between ACH Processing and async_payment_succeeded verifies signed expected amount and fulfills exactly once', async () => {
            const { order, metadata } = await createBankOrder();

            const persistedPiMetadata = {};
            mockPaymentIntentsUpdate.mockImplementation(async (_piId, { metadata: updates }) => {
                Object.assign(persistedPiMetadata, updates);
                return { id: MOCK_PI_ID, metadata: persistedPiMetadata };
            });

            // Day 0: Bank Checkout completed (processing) -> NO email, NO calendar
            const completedEvent = makeBankCompletedEvent({ eventId: 'evt_restart_1', metadata });
            mockConstructEvent.mockReturnValueOnce(completedEvent);
            mockPaymentIntentsRetrieve.mockResolvedValueOnce({
                id: MOCK_PI_ID,
                status: 'processing',
                amount: 30000,
                currency: 'usd',
                payment_method: { id: 'pm_bank_1', type: 'us_bank_account' },
                metadata: {},
            });
            expect((await sendWebhookRequest(completedEvent)).status).toBe(200);
            expect(mockSendConfirmationEmail).not.toHaveBeenCalled();
            expect(mockCreateCalendarEvent).not.toHaveBeenCalled();

            // Simulate Render server restart (all in-memory Maps & Sets wiped!)
            resetOrderStoreForTests();
            resetStripeIdempotencyForTests();
            expect(getOrderById(order.orderId)).toBeNull();

            // Day 3 (after restart): tampered amount_total MUST be rejected against HMAC-signed metadata
            const tamperedAsync = {
                id: 'evt_restart_tampered',
                type: 'checkout.session.async_payment_succeeded',
                livemode: false,
                data: {
                    object: {
                        id: MOCK_SESSION_ID,
                        status: 'complete',
                        payment_status: 'paid',
                        payment_intent: MOCK_PI_ID,
                        amount_total: 100, // tampered!
                        currency: 'usd',
                        metadata,
                    },
                },
            };
            mockConstructEvent.mockReturnValueOnce(tamperedAsync);
            mockPaymentIntentsRetrieve.mockResolvedValueOnce({
                id: MOCK_PI_ID,
                status: 'succeeded',
                amount: 100,
                currency: 'usd',
                payment_method: { id: 'pm_bank_1', type: 'us_bank_account' },
                metadata: persistedPiMetadata,
            });
            expect((await sendWebhookRequest(tamperedAsync)).status).toBe(400);

            // Day 3 (after restart): legitimate async_payment_succeeded fulfills once & persists markers
            const asyncSucceededEvent = {
                id: 'evt_restart_2',
                type: 'checkout.session.async_payment_succeeded',
                livemode: false,
                data: {
                    object: {
                        id: MOCK_SESSION_ID,
                        status: 'complete',
                        payment_status: 'paid',
                        payment_intent: MOCK_PI_ID,
                        amount_total: 30000,
                        currency: 'usd',
                        metadata,
                    },
                },
            };
            mockConstructEvent.mockReturnValueOnce(asyncSucceededEvent);
            mockPaymentIntentsRetrieve.mockResolvedValueOnce({
                id: MOCK_PI_ID,
                status: 'succeeded',
                amount: 30000,
                currency: 'usd',
                payment_method: { id: 'pm_bank_1', type: 'us_bank_account' },
                metadata: persistedPiMetadata,
            });

            const res2 = await sendWebhookRequest(asyncSucceededEvent);
            expect(res2.status).toBe(200);
            expect(res2.body.status).toBe(OrderStatus.PAID);

            const hydratedPaidOrder = getOrderById(order.orderId);
            expect(hydratedPaidOrder.status).toBe(OrderStatus.PAID);
            expect(hydratedPaidOrder.emailJob.status).toBe(EmailStatus.SENT);
            expect(hydratedPaidOrder.calendarStatus).toBe(CalendarStatus.CREATED);
            expect(persistedPiMetadata.lecharme_email_status).toBe('SENT');
            expect(persistedPiMetadata.lecharme_calendar_status).toBe('CREATED');

            expect(mockSendConfirmationEmail).toHaveBeenCalledTimes(1);
            expect(mockCreateCalendarEvent).toHaveBeenCalledTimes(1);
        });

        it('Render restart after partial failure on ACH settlement (Email sent, Calendar failed) retries ONLY Calendar without duplicating Email', async () => {
            const { order, metadata } = await createBankOrder();

            const persistedPiMetadata = {};
            mockPaymentIntentsUpdate.mockImplementation(async (_piId, { metadata: updates }) => {
                Object.assign(persistedPiMetadata, updates);
                return { id: MOCK_PI_ID, metadata: persistedPiMetadata };
            });

            const asyncSucceededEvent = {
                id: 'evt_restart_partial_1',
                type: 'checkout.session.async_payment_succeeded',
                livemode: false,
                data: {
                    object: {
                        id: MOCK_SESSION_ID,
                        status: 'complete',
                        payment_status: 'paid',
                        payment_intent: MOCK_PI_ID,
                        amount_total: 30000,
                        currency: 'usd',
                        metadata,
                    },
                },
            };

            // Attempt 1: Email succeeds (persisted to PI metadata), Calendar fails
            mockCreateCalendarEvent.mockRejectedValueOnce(new Error('Google Calendar timeout'));
            mockConstructEvent.mockReturnValueOnce(asyncSucceededEvent);
            mockPaymentIntentsRetrieve.mockResolvedValueOnce({
                id: MOCK_PI_ID,
                status: 'succeeded',
                amount: 30000,
                currency: 'usd',
                payment_method: { id: 'pm_bank_1', type: 'us_bank_account' },
                metadata: {},
            });
            expect((await sendWebhookRequest(asyncSucceededEvent)).status).toBe(200);
            expect(persistedPiMetadata.lecharme_email_status).toBe('SENT');
            expect(persistedPiMetadata.lecharme_calendar_status).toBeUndefined();
            expect(mockSendConfirmationEmail).toHaveBeenCalledTimes(1);
            expect(mockCreateCalendarEvent).toHaveBeenCalledTimes(1);

            // Simulate Render restart
            resetOrderStoreForTests();
            resetStripeIdempotencyForTests();

            // Attempt 2 (after restart): Calendar recovers; Email NOT duplicated
            mockCreateCalendarEvent.mockResolvedValueOnce(undefined);
            mockConstructEvent.mockReturnValueOnce(asyncSucceededEvent);
            mockPaymentIntentsRetrieve.mockResolvedValueOnce({
                id: MOCK_PI_ID,
                status: 'succeeded',
                amount: 30000,
                currency: 'usd',
                payment_method: { id: 'pm_bank_1', type: 'us_bank_account' },
                metadata: persistedPiMetadata,
            });

            const res2 = await sendWebhookRequest(asyncSucceededEvent);
            expect(res2.status).toBe(200);
            expect(getOrderById(order.orderId).status).toBe(OrderStatus.PAID);
            expect(getOrderById(order.orderId).calendarStatus).toBe(CalendarStatus.CREATED);
            expect(getOrderById(order.orderId).emailJob.status).toBe(EmailStatus.SENT);
            expect(mockSendConfirmationEmail).toHaveBeenCalledTimes(1);
            expect(mockCreateCalendarEvent).toHaveBeenCalledTimes(2);
        });

        it('Rejects untrusted checkout.session.async_payment_succeeded without original order data or valid HMAC integrity signature', async () => {
            const untrustedAsyncEvent = {
                id: 'evt_untrusted_async_1',
                type: 'checkout.session.async_payment_succeeded',
                livemode: false,
                data: {
                    object: {
                        id: 'cs_test_unknown_session_999',
                        status: 'complete',
                        payment_status: 'paid',
                        payment_intent: MOCK_PI_ID,
                        amount_total: 30000,
                        currency: 'usd',
                        metadata: {
                            orderId: 'ord_unknown_999',
                            clientName: 'Unknown',
                            clientEmail: 'unknown@example.com',
                        },
                    },
                },
            };

            mockConstructEvent.mockReturnValueOnce(untrustedAsyncEvent);
            mockPaymentIntentsRetrieve.mockResolvedValueOnce({
                id: MOCK_PI_ID,
                status: 'succeeded',
                amount: 30000,
                currency: 'usd',
                payment_method: { id: 'pm_bank_1', type: 'us_bank_account' },
                metadata: {},
            });

            const res = await sendWebhookRequest(untrustedAsyncEvent);
            expect(res.status).toBe(400);
            expect(res.body.error).toMatch(/trusted original order data unavailable/i);
            expect(mockSendConfirmationEmail).not.toHaveBeenCalled();
            expect(mockCreateCalendarEvent).not.toHaveBeenCalled();
        });
    });
});
