import React, { useEffect, useState, useRef } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { CheckCircle, Home, ArrowRight, Loader2, XCircle, Clock } from 'lucide-react';
import { FadeInSection } from './FadeInSection';

const BACKEND_BASE_URL = 'https://beauty-store-website-project.onrender.com';
// const BACKEND_BASE_URL = 'http://localhost:3001';

const MAX_POLL_ATTEMPTS = 6;
const POLL_INTERVAL_MS = 2000;

type DisplayStatus = 'processing' | 'success' | 'ach_confirmed' | 'pending' | 'error';

const PaymentSuccess: React.FC = () => {
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const sessionId = searchParams.get('session_id');
    const paymentIntent = searchParams.get('payment_intent');
    const [status, setStatus] = useState<DisplayStatus>('processing');
    const [message, setMessage] = useState('Verifying payment status with our server...');
    const hasLoadedLocalStorage = useRef(false);

    type PendingBooking = {
        clientName?: string;
        clientEmail?: string;
        clientAddress?: string;
        phone?: string;
        serviceName?: string;
        date?: string;
        time?: string;
    };

    const [pendingBooking, setPendingBooking] = useState<PendingBooking | null>(null);

    useEffect(() => {
        if (!hasLoadedLocalStorage.current) {
            hasLoadedLocalStorage.current = true;
            const raw = localStorage.getItem('pendingBooking');
            if (raw) {
                try {
                    setPendingBooking(JSON.parse(raw));
                } catch {
                    // Ignore malformed localStorage data
                }
                localStorage.removeItem('pendingBooking');
            }
        }

        // If no Stripe session_id is present in the URL, do NOT claim verified payment confirmation
        if (!sessionId) {
            setStatus('pending');
            setMessage(
                'Your checkout submission was received. Your appointment will be confirmed by email once payment is verified by Stripe.'
            );
            return;
        }

        let cancelled = false;
        let timeoutId: ReturnType<typeof setTimeout> | null = null;
        const controller = new AbortController();

        const scheduleNextPoll = (attempt: number) => {
            if (cancelled || attempt >= MAX_POLL_ATTEMPTS) return;
            timeoutId = setTimeout(() => {
                verifySessionStatus(attempt + 1);
            }, POLL_INTERVAL_MS);
        };

        const verifySessionStatus = async (attempt: number) => {
            try {
                const response = await fetch(
                    `${BACKEND_BASE_URL}/api/stripe/session-status?session_id=${encodeURIComponent(sessionId)}`,
                    { method: 'GET', signal: controller.signal }
                );

                if (cancelled) return;

                if (!response.ok) {
                    setStatus('pending');
                    setMessage(
                        'Checkout completed! We are finalizing your payment verification with Stripe and will send your confirmation email shortly.'
                    );
                    if (response.status === 404) {
                        scheduleNextPoll(attempt);
                    }
                    return;
                }

                const data = await response.json();
                if (cancelled) return;

                if (data.bookingData) {
                    setPendingBooking(prev => prev || data.bookingData);
                }

                const isVerifiedAchProcessing =
                    data.status === 'PENDING_PAYMENT' &&
                    data.paymentMethodType === 'bank' &&
                    data.emailStatus === 'SENT' &&
                    data.calendarStatus === 'CREATED';

                if (data.status === 'PAID') {
                    setStatus('success');
                    setMessage('Thank you for your deposit. Your payment is verified and your appointment has been secured.');
                } else if (isVerifiedAchProcessing) {
                    setStatus('ach_confirmed');
                    setMessage(
                        'Your appointment has been secured. Your bank payment is currently processing. A booking confirmation email has been sent to your email address.'
                    );
                } else if (data.status === 'PAYMENT_FAILED' && data.paymentMethodType === 'bank') {
                    navigate('/payment-error', { replace: true });
                    return;
                } else if (data.status === 'PAYMENT_FAILED' || data.status === 'CANCELED') {
                    setStatus('error');
                    setMessage('Your payment could not be completed. No confirmation was issued. Please try again or contact us.');
                } else {
                    // PENDING_PAYMENT before fulfillment completes — keep polling up to MAX_POLL_ATTEMPTS
                    setStatus('pending');
                    setMessage(
                        'Checkout completed! We are finalizing your payment verification with Stripe and will send your confirmation email shortly.'
                    );
                    scheduleNextPoll(attempt);
                }
            } catch (err) {
                if (cancelled || (err instanceof DOMException && err.name === 'AbortError')) {
                    return;
                }
                setStatus('pending');
                setMessage(
                    'Checkout completed! Your appointment confirmation email will be sent automatically once our server verifies payment with Stripe.'
                );
            }
        };

        verifySessionStatus(1);

        return () => {
            cancelled = true;
            if (timeoutId) {
                clearTimeout(timeoutId);
            }
            controller.abort();
        };
    }, [sessionId, navigate]);

    const isConfirmed = status === 'success' || status === 'ach_confirmed';

    return (
        <div className="min-h-[80vh] flex items-center justify-center bg-stone-50 px-4">
            <FadeInSection className="max-w-xl w-full bg-white p-8 md:p-12 rounded-sm shadow-xl border border-stone-100 text-center">
                <div className={`w-24 h-24 rounded-full flex items-center justify-center mx-auto mb-8 border ${
                    isConfirmed ? 'bg-green-50 border-green-100' :
                    status === 'error' ? 'bg-red-50 border-red-100' :
                    'bg-gold-50 border-gold-100'
                }`}>
                    {isConfirmed && <CheckCircle size={48} className="text-green-600" />}
                    {status === 'error' && <XCircle size={48} className="text-red-600" />}
                    {status === 'pending' && <Clock size={48} className="text-gold-600" />}
                    {status === 'processing' && <Loader2 size={48} className="text-gold-600 animate-spin" />}
                </div>

                <h1 className="font-serif text-3xl md:text-4xl text-stone-900 mb-4">
                    {status === 'processing'
                        ? 'Verifying Payment...'
                        : status === 'error'
                            ? 'Payment Not Confirmed'
                            : status === 'pending'
                                ? 'Payment Processing'
                                : status === 'ach_confirmed'
                                    ? 'Booking Confirmed!'
                                    : 'Payment Successful!'}
                </h1>

                <p className="font-sen text-stone-600 mb-8 text-lg leading-relaxed">
                    {message}
                </p>

                <div className="bg-stone-50 p-6 rounded-sm border border-stone-100 mb-8 text-left">
                    <h3 className="font-serif text-lg text-stone-900 mb-4 border-b border-stone-200 pb-2">Booking Details</h3>
                    <div className="space-y-3 font-sen text-sm text-stone-600">
                        <div className="flex justify-between">
                            <span>Status:</span>
                            <span className={`${
                                isConfirmed ? 'text-green-600' :
                                status === 'error' ? 'text-red-600' :
                                'text-gold-600'
                            } font-bold uppercase tracking-wider`}>
                                {status === 'success'
                                    ? 'Confirmed'
                                    : status === 'ach_confirmed'
                                        ? 'CONFIRMED'
                                        : status === 'error'
                                            ? 'Not Confirmed'
                                            : status === 'pending'
                                                ? 'Pending Verification'
                                                : 'Verifying...'}
                            </span>
                        </div>
                        {status === 'ach_confirmed' && (
                            <div className="flex justify-between">
                                <span>Payment Status:</span>
                                <span className="text-gold-600 font-bold uppercase tracking-wider">
                                    PROCESSING
                                </span>
                            </div>
                        )}
                        {/* {(paymentIntent || sessionId) && (
                            <div className="flex justify-between">
                                <span>Ref Code:</span>
                                <span className="font-mono text-stone-400">
                                    {(paymentIntent || sessionId || '').slice(-8).toUpperCase()}
                                </span>
                            </div>
                        )} */}
                        <div className="flex justify-between">
                            <span>Email:</span>
                            {pendingBooking && (
                                <div className="space-y-2 text-sm">
                                    <div className="flex justify-between">
                                        <span>{pendingBooking.clientEmail}</span>
                                    </div>
                                </div>
                            )}
                        </div>

                        {pendingBooking?.clientAddress && (
                            <div className="flex justify-between">
                                <span>Address:</span>
                                <div className="space-y-2 text-sm text-right max-w-[200px]">
                                    <span>{pendingBooking.clientAddress}</span>
                                </div>
                            </div>
                        )}
                        <div className="flex justify-between">
                            <span>Date:</span>
                            {pendingBooking && (
                                <div className="space-y-2 text-sm">
                                    <div className="flex justify-between">
                                        <span>{pendingBooking.date}</span>
                                    </div>
                                </div>
                            )}
                        </div>
                        <div className="flex justify-between">
                            <span>Time:</span>
                            {pendingBooking && (
                                <div className="space-y-2 text-sm">
                                    <div className="flex justify-between">
                                        <span>{pendingBooking.time}</span>
                                    </div>
                                </div>
                            )}
                        </div>
                        <div className="flex justify-between">
                            <span>Service:</span>
                            {pendingBooking && (
                                <div className="space-y-2 text-sm">
                                    <div className="flex justify-between">
                                        <span>{pendingBooking.serviceName}</span>
                                    </div>
                                </div>
                            )}
                        </div>
                    </div>
                </div>

                <div className="flex flex-col sm:flex-row gap-4 justify-center">
                    <Link
                        to="/"
                        className="group flex-1 py-3 px-6 bg-stone-900 text-white font-outfit uppercase tracking-widest text-xs font-bold hover:bg-gold-500 transition-all duration-300 flex items-center justify-center gap-2"
                    >
                        <Home size={16} />
                        Home
                    </Link>
                    <Link
                        to="/services"
                        className="group flex-1 py-3 px-6 border border-stone-200 text-stone-600 font-outfit uppercase tracking-widest text-xs font-bold hover:border-gold-500 hover:text-gold-500 transition-all duration-300 flex items-center justify-center gap-2"
                    >
                        Book Another
                        <ArrowRight size={16} className="group-hover:translate-x-1 transition-transform" />
                    </Link>
                </div>
            </FadeInSection>
        </div>
    );
};

export default PaymentSuccess;
