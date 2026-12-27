/**
 * backend/tests/email.test.js
 *
 * Tests for:
 * 1. Actual confirmation_email.html rendering via sendConfirmationEmail():
 *    - Card & Apple Pay emails remain byte-for-byte unchanged (no Payment Status field).
 *    - Bank Account processing emails include ONLY "Payment Status: Processing"
 *      in the existing Appointment Summary box using existing styling.
 *    - Bank Account already-paid emails display "Payment Status: Paid".
 *    - Existing subject, sender, recipients, BCC, wording, and layout are preserved.
 * 2. Regression test for POST /api/send-inquiry (unchanged inquiry functionality).
 *
 * External dependency mocked: 'resend' SDK only (no real emails ever sent).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';

const { mockResendSend } = vi.hoisted(() => ({
    mockResendSend: vi.fn(),
}));

vi.mock('resend', () => ({
    Resend: vi.fn(() => ({
        emails: {
            send: mockResendSend,
        },
    })),
}));

import { sendConfirmationEmail, sendPaymentFailedEmail } from '../services/email.service.js';
import app from '../app.js';

const BASE_BOOKING = {
    clientName:    'Jane Doe',
    clientEmail:   'jane@example.com',
    clientPhone:   '714-555-0123',
    clientAddress: '123 Ocean View Dr, Huntington Beach, CA',
    serviceName:   'Bridal Makeup & Hair (1 time)',
    date:          '2026-12-15',
    time:          '10:00',
};

describe('Confirmation Email Template & Inquiry Regression', () => {
    beforeEach(() => {
        mockResendSend.mockReset();
        mockResendSend.mockResolvedValue({ data: { id: 're_test_123' }, error: null });
        delete process.env.DISABLE_EMAIL;
    });

    describe('sendConfirmationEmail() template integrity', () => {
        it('Card / Apple Pay confirmation email preserves exact template without Payment Status row', async () => {
            await sendConfirmationEmail(BASE_BOOKING);

            expect(mockResendSend).toHaveBeenCalledTimes(1);
            const [sent] = mockResendSend.mock.calls[0];

            expect(sent.from).toBe('Le Charme Beauty <booking@lecharmeboutique.com>');
            expect(sent.to).toEqual(['jane@example.com']);
            expect(sent.bcc).toEqual([
                'Lecharme.beauteboutique@gmail.com',
                'thanhphongchupanh@gmail.com',
            ]);
            expect(sent.subject).toBe('Booking Confirmed: Bridal Makeup & Hair (1 time) - 2026-12-15');

            expect(sent.html).toContain('<h2>Le Charme Beaute</h2>');
            expect(sent.html).toContain('<strong>Jane Doe</strong>');
            expect(sent.html).toContain('<strong>Bridal Makeup &amp; Hair (1 time)</strong>');
            expect(sent.html).toContain('<strong>2026-12-15</strong>');
            expect(sent.html).toContain('<strong>10:00</strong>');
            expect(sent.html).toContain('<strong>123 Ocean View Dr, Huntington Beach, CA</strong>');
            expect(sent.html).not.toContain('Payment Status:');
            expect(sent.html).not.toContain('{{paymentStatusRow}}');
        });

        it('Bank Account processing email adds ONLY "Payment Status: Processing" using existing details-box styling', async () => {
            await sendConfirmationEmail(BASE_BOOKING);
            const cardHtml = mockResendSend.mock.calls[0][0].html;

            await sendConfirmationEmail({
                ...BASE_BOOKING,
                paymentStatus: 'Processing',
            });

            expect(mockResendSend).toHaveBeenCalledTimes(2);
            const [bankSent] = mockResendSend.mock.calls[1];

            // Subject, sender, recipients, BCC unchanged
            expect(bankSent.from).toBe('Le Charme Beauty <booking@lecharmeboutique.com>');
            expect(bankSent.to).toEqual(['jane@example.com']);
            expect(bankSent.bcc).toEqual([
                'Lecharme.beauteboutique@gmail.com',
                'thanhphongchupanh@gmail.com',
            ]);
            expect(bankSent.subject).toBe('Booking Confirmed: Bridal Makeup & Hair (1 time) - 2026-12-15');

            const expectedRow =
                '\n                <div style="margin-bottom: 8px;"><span class="label">Payment Status:</span> <br> <strong>Processing</strong></div>';

            expect(bankSent.html).toContain(expectedRow);
            // Removing ONLY the single added Payment Status row must equal the Card email byte-for-byte
            expect(bankSent.html.replace(expectedRow, '')).toBe(cardHtml);
        });

        it('Bank Account already-paid email displays "Payment Status: Paid" instead of Processing', async () => {
            await sendConfirmationEmail({
                ...BASE_BOOKING,
                paymentStatus: 'Paid',
            });

            const [sent] = mockResendSend.mock.calls[0];
            expect(sent.html).toContain(
                '<div style="margin-bottom: 8px;"><span class="label">Payment Status:</span> <br> <strong>Paid</strong></div>'
            );
            expect(sent.html).not.toContain('<strong>Processing</strong>');
        });
    });

    describe('sendPaymentFailedEmail()', () => {
        it('sends payment failure notification to customer and Le Charme Studio', async () => {
            await sendPaymentFailedEmail({
                ...BASE_BOOKING,
                orderId:   'ord_fail_123',
                sessionId: 'cs_test_fail_123',
            });

            expect(mockResendSend).toHaveBeenCalledTimes(1);
            const [sent] = mockResendSend.mock.calls[0];

            expect(sent.from).toBe('Le Charme Beauty <booking@lecharmeboutique.com>');
            expect(sent.to).toEqual(['jane@example.com']);
            expect(sent.bcc).toEqual([
                'Lecharme.beauteboutique@gmail.com',
                'thanhphongchupanh@gmail.com',
            ]);
            expect(sent.subject).toBe('Payment Unsuccessful: Bridal Makeup & Hair (1 time) - 2026-12-15');
            expect(sent.html).toContain('Failed');
            expect(sent.html).toContain('ord_fail_123');
        });
    });

    describe('POST /api/send-inquiry regression', () => {
        it('returns 400 when required contact info is missing', async () => {
            const res = await request(app)
                .post('/api/send-inquiry')
                .send({ name: 'Jane' });

            expect(res.status).toBe(400);
            expect(mockResendSend).not.toHaveBeenCalled();
        });

        it('sends inquiry email and returns 200 for valid inquiry submission', async () => {
            const res = await request(app)
                .post('/api/send-inquiry')
                .send({
                    name:        'Jane Doe',
                    email:       'jane@example.com',
                    phone:       '714-555-0123',
                    travelfee:   'In-Studio',
                    date:        '2026-12-20',
                    time:        '11:00',
                    serviceName: 'Bridal All-Day Service',
                    message:     'Looking forward to a consultation.',
                });

            expect(res.status).toBe(200);
            expect(res.body).toEqual({ success: true });
            expect(mockResendSend).toHaveBeenCalledTimes(1);
            expect(mockResendSend.mock.calls[0][0]).toMatchObject({
                to:      ['Lecharme.beauteboutique@gmail.com'],
                replyTo: 'jane@example.com',
                subject: 'New Inquiry from Jane Doe',
            });
        });
    });
});
