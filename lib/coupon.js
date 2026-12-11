/*
 * Coupon validation shared by api/validate-coupon.js and api/create-payment-intent.js.
 * Only active Stripe promotion codes are accepted. The Stripe client is passed in by
 * the caller. Any doubt means no discount: resolveCoupon never throws, and nothing
 * returned here carries a customer email.
 */
const DEFAULT_INTERNAL_URL = 'https://ei-internal-production.up.railway.app';

const MESSAGES = {
    not_found: 'Coupon not found',
    inactive: 'This coupon has expired or is no longer active',
    expired: 'Coupon expired',
    max_redemptions: 'Coupon fully redeemed',
    email_required: 'Please enter your email first',
    email_restricted: 'This coupon is not available for your email',
    minimum_currency: 'This coupon is not available for this order',
    not_first_order: 'Coupon valid only for first order',
    not_second_order: 'For your second online order only. Use the same email as your first one.',
    not_lapsed: 'For past customers only, 90 days after your last purchase (online or in store).',
    code_used: "You've already used this code",
    technical: 'Could not validate the coupon, please try again'
};

function normalizeEmail(email) {
    return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

// Euros in, euros out, never more than the subtotal, rounded to cents.
function computeDiscount(coupon, subtotal) {
    let discount = 0;
    if (coupon.percent_off) {
        discount = subtotal * (coupon.percent_off / 100);
    } else if (coupon.amount_off) {
        discount = coupon.amount_off / 100; // amount_off in cents
    }
    return Number(Math.min(discount, subtotal).toFixed(2));
}

// Rules per code, on top of whatever Stripe says: each returns a reject reason or null.
const LAPSED_MS = 90 * 24 * 60 * 60 * 1000; // 90 full days
const CODE_RULES = {
    CATBACK10: history => (history.website_orders === 1 ? null : 'not_second_order'),
    // last_purchase_at covers website and POS. No upper limit here.
    MISSEDYOU15: history => {
        if (history.code_used) return 'code_used';
        const last = history.last_purchase_at;
        return last !== null && Date.now() - Date.parse(last) >= LAPSED_MS ? null : 'not_lapsed';
    }
};

// Throws unless the internal answers with a boolean has_orders.
async function fetchHistory(email, code) {
    const internalUrl = process.env.INTERNAL_API_URL || DEFAULT_INTERNAL_URL;
    const res = await fetch(
        `${internalUrl}/api/sales/website/has-orders?email=${encodeURIComponent(email)}`
            + (code ? `&code=${encodeURIComponent(code)}` : ''),
        {
            headers: { 'x-webhook-secret': process.env.INTERNAL_WEBHOOK_SECRET || '' },
            signal: AbortSignal.timeout(3000)
        }
    );
    if (!res.ok) throw Object.assign(new Error('has-orders failed'), { detail: `http_${res.status}` });
    const data = await res.json();
    if (!data || typeof data.has_orders !== 'boolean') {
        throw Object.assign(new Error('has-orders failed'), { detail: 'bad_response' });
    }
    return data;
}

// Website orders only.
async function hasWebsiteOrders(email) {
    return (await fetchHistory(email)).has_orders;
}

// For CODE_RULES every field is required: an older internal answers only has_orders.
async function fetchFullHistory(email, code) {
    const data = await fetchHistory(email, code);
    const last = data.last_purchase_at;
    if (!Number.isInteger(data.website_orders) || typeof data.code_used !== 'boolean'
        || !(last === null || (typeof last === 'string' && !Number.isNaN(Date.parse(last))))) {
        throw Object.assign(new Error('has-orders failed'), { detail: 'missing_fields' });
    }
    return data;
}

function reject(reason, message = MESSAGES[reason]) {
    return { ok: false, reason, message };
}

/**
 * @returns {Promise<object>} { ok: true, coupon, promoCode, discount } or
 *   { ok: false, reason, message } (technical failures also carry step and error)
 */
async function resolveCoupon({ stripe, code, email, subtotal }) {
    let step = 'promotion_code';
    try {
        // No `active` filter, so an inactive code can be told apart from an unknown one
        const promotions = await stripe.promotionCodes.list({
            code: String(code).trim().toUpperCase(),
            limit: 10
        });
        const promoCode = promotions.data.find(p => p.active);
        if (!promoCode) return reject(promotions.data.length > 0 ? 'inactive' : 'not_found');

        const coupon = promoCode.coupon;
        if (!coupon.valid || (coupon.redeem_by && Date.now() / 1000 > coupon.redeem_by)) {
            return reject('expired');
        }
        if (coupon.max_redemptions && coupon.times_redeemed >= coupon.max_redemptions) {
            return reject('max_redemptions');
        }

        const typedEmail = normalizeEmail(email);

        const restrictedEmail = promoCode.metadata && promoCode.metadata.restricted_email;
        if (restrictedEmail) {
            if (!typedEmail) return reject('email_required');
            if (typedEmail !== normalizeEmail(restrictedEmail)) return reject('email_restricted');
        }

        const restrictions = promoCode.restrictions || {};
        const minimumCents = restrictions.minimum_amount;
        if (minimumCents) {
            const currency = restrictions.minimum_amount_currency;
            if (currency && currency !== 'eur') return reject('minimum_currency');
            // Written so that a non-numeric subtotal is rejected too
            if (!(Math.round(Number(subtotal) * 100) >= minimumCents)) {
                return reject('minimum', `This coupon requires a minimum order of €${(minimumCents / 100).toFixed(2)}`);
            }
        }

        if (promoCode.customer) {
            if (!typedEmail) return reject('email_required');
            step = 'customer';
            const customerId = typeof promoCode.customer === 'string' ? promoCode.customer : promoCode.customer.id;
            const customer = await stripe.customers.retrieve(customerId);
            if (!customer || customer.deleted || normalizeEmail(customer.email) !== typedEmail) {
                return reject('email_restricted');
            }
        }

        const firstOrderOnly = restrictions.first_time_transaction === true
            || (coupon.metadata && coupon.metadata.first_order_only === 'true');
        if (firstOrderOnly) {
            if (!typedEmail) return reject('email_required');
            step = 'first_order';
            if (await hasWebsiteOrders(typedEmail)) return reject('not_first_order');
        }

        const ruleCode = String(code).trim().toUpperCase();
        const codeRule = CODE_RULES[ruleCode];
        if (codeRule) {
            if (!typedEmail) return reject('email_required');
            step = 'code_rule';
            const refusal = codeRule(await fetchFullHistory(typedEmail, ruleCode));
            if (refusal) return reject(refusal);
        }

        return { ok: true, coupon, promoCode, discount: computeDiscount(coupon, subtotal) };
    } catch (err) {
        // Error messages are not passed on: a fetch error can quote the URL, which has the email
        return { ...reject('technical'), step, error: err && (err.detail || err.type || err.name) };
    }
}

module.exports = { resolveCoupon };
