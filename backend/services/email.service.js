import path from 'path';
import fs from 'fs/promises';
import { fileURLToPath } from 'url';
import { Resend } from 'resend';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);

const resend = new Resend(process.env.RESEND_API_KEY);

/**
 * Escapes HTML special characters to prevent HTML/script injection in emails.
 *
 * @param {string} value
 * @returns {string}
 */
const escapeHtml = (value) => {
    if (value === null || value === undefined) return '';
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
};

/**
 * Sends a booking confirmation email to the client and the boutique inbox.
 * Uses Resend API (not SMTP) — avoids Render's SMTP port restrictions.
 *
 * CRITICAL: Must ONLY be called after verified Stripe payment success.
 *
 * @param {object} params
 * @param {string} params.clientName
 * @param {string} params.clientEmail
 * @param {string} params.clientPhone
 * @param {string} params.clientAddress
 * @param {string} params.serviceName
 * @param {string} params.date
 * @param {string} params.time
 * @param {string} [params.paymentStatus] Optional payment status label (e.g. 'Processing' or 'Paid' for Bank ACH)
 */
export const sendConfirmationEmail = async ({
    clientName,
    clientEmail,
    clientPhone,
    clientAddress,
    serviceName,
    date,
    time,
    paymentStatus,
}) => {
    if (!clientEmail || typeof clientEmail !== 'string' || !clientEmail.trim()) {
        throw new Error('Cannot send confirmation email: clientEmail is missing');
    }

    if (process.env.DISABLE_EMAIL === 'true') {
        console.log(`📧 Confirmation email skipped for ${clientEmail}`);
        return { skipped: true };
    }

    const templatePath = path.join(
        __dirname,
        '..',
        'templates',
        'confirmation_email.html'
    );

    let htmlContent = await fs.readFile(templatePath, 'utf8');

    const paymentStatusRow = paymentStatus
        ? `\n                <div style="margin-bottom: 8px;"><span class="label">Payment Status:</span> <br> <strong>${escapeHtml(paymentStatus)}</strong></div>`
        : '';

    htmlContent = htmlContent
        .replace(/{{clientName}}/g,       escapeHtml(clientName))
        .replace(/{{serviceName}}/g,      escapeHtml(serviceName))
        .replace(/{{date}}/g,             escapeHtml(date))
        .replace(/{{time}}/g,             escapeHtml(time))
        .replace(/{{location}}/g,         escapeHtml(clientAddress || 'In-Studio'))
        .replace(/{{clientPhone}}/g,      escapeHtml(clientPhone))
        .replace(/{{paymentStatusRow}}/g, paymentStatusRow);

    const result = await resend.emails.send({
        from: 'Le Charme Beauty <booking@lecharmeboutique.com>',
        to: [clientEmail.trim()],
        bcc: [
            'Lecharme.beauteboutique@gmail.com',
            'thanhphongchupanh@gmail.com',
        ],
        subject: `Booking Confirmed: ${serviceName} - ${date}`,
        html: htmlContent,
    });

    if (result && result.error) {
        throw new Error(result.error.message || 'Resend email delivery failed');
    }

    console.log(`✅ Confirmation email sent to ${clientEmail}`, result);
    return result;
};

/**
 * Sends a new bridal/custom inquiry notification to the boutique inbox.
 * Uses Resend API (not SMTP) — avoids Render's SMTP port restrictions.
 *
 * @param {object} params
 * @param {string} params.name
 * @param {string} params.email
 * @param {string} params.phone
 * @param {string} params.travelfee
 * @param {string} params.date
 * @param {string} params.time
 * @param {string} params.serviceName
 * @param {string} params.message
 */
export const sendInquiryEmail = async ({ name, email, phone, travelfee, date, time, serviceName, message }) => {
    if (process.env.DISABLE_EMAIL === 'true') {
        console.log(`📧 Inquiry email skipped for ${email}`);
        return { skipped: true };
    }

    const templatePath = path.join(
        __dirname,
        '..',
        'templates',
        'inquiry_email.html'
    );

    let htmlContent = await fs.readFile(templatePath, 'utf8');

    const safeMessage = message
        ? escapeHtml(message).replace(/\n/g, '<br>')
        : 'No extra message provided.';

    htmlContent = htmlContent
        .replace(/{{name}}/g,        escapeHtml(name))
        .replace(/{{email}}/g,       escapeHtml(email))
        .replace(/{{phone}}/g,       escapeHtml(phone))
        .replace(/{{travelfee}}/g,   escapeHtml(travelfee ?? ''))
        .replace(/{{date}}/g,        escapeHtml(date ?? ''))
        .replace(/{{time}}/g,        escapeHtml(time ?? ''))
        .replace(/{{serviceName}}/g, escapeHtml(serviceName || 'General Inquiry'))
        .replace(/{{message}}/g,     safeMessage);

    const result = await resend.emails.send({
        from: 'Le Charme Beauty <booking@lecharmeboutique.com>',
        to: [
            'Lecharme.beauteboutique@gmail.com',
        ],
        bcc: [
            'thanhphongchupanh@gmail.com',
        ],
        replyTo: email ? email.trim() : undefined,
        subject: `New Inquiry from ${name}`,
        html: htmlContent,
    });

    if (result && result.error) {
        throw new Error(result.error.message || 'Resend inquiry email delivery failed');
    }

    console.log(`✅ Inquiry email sent from ${email}`, result);
    return result;
};

/**
 * Sends a payment failure notification email to both the customer and
 * Le Charme Studio when an ACH bank payment fails.
 * Uses Resend API (not SMTP) — avoids Render's SMTP port restrictions.
 *
 * @param {object} params
 * @param {string} [params.clientName]
 * @param {string} [params.clientEmail]
 * @param {string} [params.clientPhone]
 * @param {string} [params.clientAddress]
 * @param {string} [params.serviceName]
 * @param {string} [params.date]
 * @param {string} [params.time]
 * @param {string} [params.orderId]
 * @param {string} [params.sessionId]
 */
export const sendPaymentFailedEmail = async ({
    clientName,
    clientEmail,
    clientPhone,
    clientAddress,
    serviceName,
    date,
    time,
    orderId,
    sessionId,
}) => {
    const trimmedClientEmail =
        typeof clientEmail === 'string' && clientEmail.trim()
            ? clientEmail.trim()
            : null;

    if (process.env.DISABLE_EMAIL === 'true') {
        console.log(`📧 Payment failure email skipped (order=${orderId ?? 'unknown'})`);
        return { skipped: true };
    }

    const templatePath = path.join(
        __dirname,
        '..',
        'templates',
        'payment_failed_email.html'
    );

    let htmlContent = await fs.readFile(templatePath, 'utf8');

    const reference = orderId || sessionId || 'N/A';

    htmlContent = htmlContent
        .replace(/{{clientName}}/g,  escapeHtml(clientName || 'Valued Client'))
        .replace(/{{serviceName}}/g, escapeHtml(serviceName || 'Appointment'))
        .replace(/{{date}}/g,        escapeHtml(date || 'N/A'))
        .replace(/{{time}}/g,        escapeHtml(time || 'N/A'))
        .replace(/{{location}}/g,    escapeHtml(clientAddress || 'In-Studio'))
        .replace(/{{clientPhone}}/g, escapeHtml(clientPhone || ''))
        .replace(/{{reference}}/g,   escapeHtml(reference));

    const recipients = trimmedClientEmail
        ? {
              to: [trimmedClientEmail],
              bcc: [
                  'Lecharme.beauteboutique@gmail.com',
                  'thanhphongchupanh@gmail.com',
              ],
          }
        : {
              to: ['Lecharme.beauteboutique@gmail.com'],
              bcc: ['thanhphongchupanh@gmail.com'],
          };

    const result = await resend.emails.send({
        from: 'Le Charme Beauty <booking@lecharmeboutique.com>',
        ...recipients,
        subject: `Payment Unsuccessful: ${serviceName || 'Booking'} - ${date || 'Pending'}`,
        html: htmlContent,
    });

    if (result && result.error) {
        throw new Error(result.error.message || 'Resend payment failure email delivery failed');
    }

    console.log(`✅ Payment failure email sent (order=${orderId ?? 'unknown'})`, result);
    return result;
};
