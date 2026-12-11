const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY, { apiVersion: '2023-10-16' });
const captureException = (err, ctx) => { console.error('[sentry-stub]', err && err.message, ctx); };
const { z } = require('zod');
const logger = { info: console.log, warn: console.warn, error: console.error, debug: console.log };

// Conditional debug logging helper
const debug = process.env.NODE_ENV === 'development' 
  ? (...args) => logger.debug(...args)
  : () => {};
const fs = require('fs');
const path = require('path');

// Runtime environment diagnostic (do NOT log full secrets)
logger.info('Environment check', {
  hasStripeKey: !!process.env.STRIPE_SECRET_KEY,
  hasFirebaseAccount: !!process.env.FIREBASE_SERVICE_ACCOUNT,
  hasWebhookSecret: !!process.env.STRIPE_WEBHOOK_SECRET
});

// Black Cat Friday campaign: lib/campaign.js + campaign.config.json at the repo root
// (never api/lib, which .vercelignore excludes). Loaded defensively: any failure or an
// invalid config leaves campaign = null and payments continue at normal prices.
// Not wired into the totals yet.
let campaign = null;
let campaignConfig = null;
try {
  const campaignLib = require('../lib/campaign');
  const campaignCfg = require('../campaign.config.json');
  const campaignCheck = campaignLib.validateConfig(campaignCfg);
  if (campaignCheck.ok) {
    campaign = campaignLib;
    campaignConfig = campaignCfg;
    logger.info('Campaign loaded', {
      label: campaignCfg.label,
      enabled: campaignCfg.enabled,
      startsAt: campaignCfg.startsAt,
      endsAt: campaignCfg.endsAt,
      vaultItems: campaignCfg.vault.items.length,
      bundles: Array.isArray(campaignCfg.bundles) ? campaignCfg.bundles.length : 0
    });
  } else {
    logger.error('Campaign disabled: invalid config', { errors: campaignCheck.errors });
  }
} catch (err) {
  logger.error('Campaign disabled: failed to load', { error: err && err.message });
}

// Load and merge all JSON product files from `data/` so the backend
// has a single `stripeProducts` object even if `stripe-products.json` is missing.
async function loadProducts() {
  const INTERNAL_URL = process.env.INTERNAL_API_URL || 'https://ei-internal-production.up.railway.app';
  const INTERNAL_KEY = process.env.CRM_SECRET || '';
  try {
    const res = await fetch(`${INTERNAL_URL}/api/products`, {
      headers: { 'x-crm-secret': INTERNAL_KEY, 'Accept': 'application/json' },
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) throw new Error(`Internal API returned ${res.status}`);
    const rows = await res.json();

    // rows is an array of flat rows: { id, name, category, variant_id, label, price_ex, stock }
    // Build the same shape the rest of the file expects:
    // { [productId]: { basic: { price }, variants: [{ id, price, label }] } }
    const merged = {};
    const nowMs = Date.now();
    for (const row of rows) {
      const pid = row.id;
      // Active promotion: promo_price_ex present and either no expiry or an
      // expiry still in the future. Anything else falls back to price_ex.
      const promoActive =
        row.promo_price_ex !== null &&
        row.promo_price_ex !== undefined &&
        (row.promo_ends_at === null ||
          row.promo_ends_at === undefined ||
          new Date(row.promo_ends_at).getTime() > nowMs);
      const basePriceEx = promoActive ? row.promo_price_ex : row.price_ex;
      const priceGross = parseFloat((parseFloat(basePriceEx) * 1.23).toFixed(2));
      if (!merged[pid]) {
        merged[pid] = { id: pid, name: row.name, basic: { price: priceGross }, variants: [] };
      }
      merged[pid].variants.push({
        id: row.variant_id,
        label: row.label,
        price: priceGross,
        listPrice: parseFloat((parseFloat(row.price_ex) * 1.23).toFixed(2)),
        promoActive,
        stock: row.stock
      });
    }
    return merged;
  } catch (err) {
    logger.warn('Failed to fetch live prices from internal — falling back to local JSON', { error: err && err.message });

    // Fallback: local JSON files
    const dataDir = path.join(__dirname, '..', 'data');
    let merged = {};
    try {
      const files = fs.readdirSync(dataDir).filter((f) => f.endsWith('.json'));
      for (const file of files) {
        try {
          const obj = require(path.join('..', 'data', file));
          if (obj && typeof obj === 'object') merged = { ...merged, ...obj };
        } catch (e) {
          logger.warn('Failed to load data file', { file, error: e && e.message });
        }
      }
      for (const [id, product] of Object.entries(merged)) {
        if (!product || typeof product !== 'object') continue;
        if (!product.basic && typeof product.price === 'number') {
          merged[id].basic = { price: product.price };
        }
        if (!product.price && product.variants && product.variants[0]) {
          merged[id].price = product.variants[0].price;
          if (!merged[id].basic) merged[id].basic = { price: product.variants[0].price };
        }
      }
    } catch (e) {
      logger.warn('Data directory not found or unreadable', { error: e && e.message });
    }
    return merged;
  }
}

let stripeProducts = {};
// Timestamp (ms) of the last successful `loadProducts()` population.
// The cache lives on a warm serverless instance, so without a TTL a price
// change in the internal API would never reach that instance. 60s matches the
// Cache-Control window used by api/catalog.js.
let stripeProductsCachedAt = 0;
const STRIPE_PRODUCTS_TTL_MS = 60 * 1000;

const _rlMap = new Map();
function checkRateLimit(key) {
  const now = Date.now();
  const entry = _rlMap.get(key);
  if (!entry || now > entry.resetAt) {
    _rlMap.set(key, { count: 1, resetAt: now + 60000 });
    return { allowed: true };
  }
  if (entry.count >= 30) return { allowed: false };
  entry.count++;
  return { allowed: true };
}

/**
 * Calculate shipping cost based on subtotal and address
 * @param {number} subtotal - Cart subtotal in EUR
 * @param {object} address - Shipping address with postalCode
 * @param {object} out - Out-param: receives `method`, the shipping method actually
 *                       charged (differs from the requested one when 'same-day'
 *                       does not qualify and falls back to the standard rate)
 * @returns {number} Shipping cost in EUR
 */
function calculateShipping(subtotal, address = {}, out = {}) {
  const FREE_SHIPPING_THRESHOLD = 150;
  const STANDARD_RATE = 13.00;
  const SAMEDAY_RATE = 14.99;
  const PICKUP_RATE = 0;

  // Decide the method first: a 'same-day' request only stands for a D01-D08
  // postcode before 2PM Dublin time; otherwise it becomes 'standard'. This runs
  // before the free-shipping check so an order over the threshold is not
  // recorded as same-day when it does not qualify.
  let method = address.method || 'standard';
  if (method === 'same-day') {
    const isDublinCentral = !!address.postalCode && /^D0[1-8]/i.test(address.postalCode.trim());
    const nowHour = new Date().toLocaleString('en-IE', { timeZone: 'Europe/Dublin', hour: 'numeric', hour12: false });
    if (!(isDublinCentral && Number(nowHour) < 14)) {
      method = 'standard';
    }
  }
  out.method = method;

  // Free shipping above threshold (every method, same-day included)
  if (subtotal >= FREE_SHIPPING_THRESHOLD) {
    return 0;
  }
  if (method === 'pickup') {
    return PICKUP_RATE;
  }
  if (method === 'same-day') {
    return SAMEDAY_RATE;
  }
  return STANDARD_RATE;
}

/**
 * Validate and calculate cart total from items
 * @param {array} cartItems - Array of cart items from frontend
 * @returns {object} Calculated totals { subtotal, shipping, vat, total }
 */
// Resolve incoming item id to a product and optional variant id using heuristics.
function resolveProductById(itemId) {
  if (!itemId || typeof itemId !== 'string') return null;

  // Exact match first
  if (stripeProducts[itemId]) return { product: stripeProducts[itemId], variantId: null, matchedId: itemId };

  const tokens = itemId.split('-');

  // Detect duplicated prefix (e.g. "gloo-stencil-gloo-stencil-30ml" -> "gloo-stencil-30ml")
  for (let k = 1; k <= Math.floor(tokens.length / 2); k++) {
    let repeated = true;
    for (let i = 0; i < k; i++) {
      if (tokens[i] !== tokens[i + k]) {
        repeated = false;
        break;
      }
    }
    if (repeated) {
      const candidate = tokens.slice(k).join('-');
      // If candidate matches a top-level product key
      if (stripeProducts[candidate]) return { product: stripeProducts[candidate], variantId: null, matchedId: candidate, note: 'removed duplicated prefix' };
      // Otherwise check if candidate matches any variant id or variant.priceId
      for (const p of Object.values(stripeProducts)) {
        if (p.variants && Array.isArray(p.variants)) {
          for (const v of p.variants) {
            if (v.id === candidate || v.priceId === candidate || v.stripe_price_id === candidate) {
              return { product: p, variantId: v.id || v.priceId, matchedId: p.id, note: 'removed duplicated prefix -> matched variant' };
            }
          }
        }
      }
    }
  }

  // Search for variant id or price id across products
  for (const p of Object.values(stripeProducts)) {
    if (p.variants && Array.isArray(p.variants)) {
      for (const v of p.variants) {
        if (v.id === itemId || v.priceId === itemId || v.stripe_price_id === itemId) {
          return { product: p, variantId: v.id || v.priceId, matchedId: p.id };
        }
      }
    }
  }

  // Try suffix matching (last 1..3 tokens) against variant ids
  for (let i = 1; i <= Math.min(3, tokens.length - 1); i++) {
    const suffix = tokens.slice(tokens.length - i).join('-');
    for (const p of Object.values(stripeProducts)) {
      if (p.variants && p.variants.find(v => v.id === suffix)) {
        return { product: p, variantId: suffix, matchedId: p.id, note: 'matched by suffix' };
      }
    }
  }

  return null;
}

// Readable "Product variant" for customer messages: plain text, no markup, max 80 chars.
function campaignDisplayName(product, variant) {
  const clean = (v) => (typeof v === 'string' ? v.replace(/[<>&"'`\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim() : '');
  const name = clean(product && product.name);
  const label = clean(variant && variant.label);
  const full = (label && label !== name ? `${name} ${label}` : name).trim();
  return full.slice(0, 80).trim();
}

async function validateAndCalculateTotal(cartItems, shippingAddress = {}, couponCode = null, clientDiscount = 0, customerEmail = '') {
  const cacheEmpty = !stripeProducts || Object.keys(stripeProducts).length === 0;
  const cacheStale = (Date.now() - stripeProductsCachedAt) > STRIPE_PRODUCTS_TTL_MS;
  if (cacheEmpty || cacheStale) {
    stripeProducts = await loadProducts();
    stripeProductsCachedAt = Date.now();
  }

  if (!Array.isArray(cartItems) || cartItems.length === 0) {
    throw new Error('Invalid cart: no items provided');
  }

  let subtotal = 0;
  // Black Cat Friday: one line per resolved variant, integer cents VAT included.
  // Built here only; compute() is wired in a later step.
  const campaignLines = [];
  // Variant the server resolved for each item, same order as cartItems ('' when none)
  const itemVariantIds = [];

  // Calculate subtotal from backend prices (source of truth)
  for (const item of cartItems) {
    // Resolve product (accept a few malformed/variant id formats)
    const resolved = resolveProductById(item.id);

    if (!resolved || !resolved.product) {
      logger.error('Available products', Object.keys(stripeProducts));
      throw new Error(`Invalid product ID: ${item.id}`);
    }

    const product = resolved.product;

    if (resolved.matchedId && resolved.matchedId !== item.id) {
      logger.info('Mapped incoming item id', {
        from: item.id,
        to: resolved.matchedId,
        note: resolved.note || ''
      });
    }

    const quantity = parseInt(item.quantity, 10);
    if (isNaN(quantity) || quantity <= 0 || quantity > 100) {
      throw new Error(`Invalid quantity for ${item.id}: ${item.quantity}`);
    }

    // Determine price: prefer variant price when resolved, otherwise product.basic.price
    let price;
    if (resolved.variantId) {
      const variant = (product.variants || []).find(v => v.id === resolved.variantId || v.priceId === resolved.variantId || v.stripe_price_id === resolved.variantId);
      price = (variant && typeof variant.price === 'number') ? variant.price : (product.basic && typeof product.basic.price === 'number' ? product.basic.price : product.price);
    } else {
      price = (product.basic && typeof product.basic.price === 'number') ? product.basic.price : product.price;
    }

    if (typeof price !== 'number') {
      throw new Error(`Invalid product data for: ${item.id}`);
    }

    // Use BACKEND price (not frontend!)
    subtotal += price * quantity;
    itemVariantIds.push(resolved.variantId || '');

    // Campaign line: euros -> cents only at this boundary. Missing or invalid data
    // becomes a safe default (no Vault discount on that line), never a guess.
    const campaignVariant = resolved.variantId
      ? (product.variants || []).find(v => v.id === resolved.variantId || v.priceId === resolved.variantId || v.stripe_price_id === resolved.variantId)
      : (Array.isArray(product.variants) ? product.variants[0] : null);
    const lineProductId = product.id || resolved.matchedId || '';
    const lineVariantId = (campaignVariant && campaignVariant.id) || resolved.variantId || lineProductId;
    const linePaidCents = Math.round(price * 100);
    const lineListOk = !!campaignVariant && typeof campaignVariant.listPrice === 'number' && Number.isFinite(campaignVariant.listPrice);
    const lineStockNum = (campaignVariant && campaignVariant.stock !== null && campaignVariant.stock !== undefined && campaignVariant.stock !== '') ? Number(campaignVariant.stock) : NaN;
    const lineStock = Number.isInteger(lineStockNum) ? Math.max(0, lineStockNum) : null;
    // Same variant on several lines: merge so per-order caps and stock apply to the total
    const lineExisting = campaignLines.find(l => l.productId === lineProductId && l.variantId === lineVariantId);
    if (lineExisting) {
      lineExisting.qty += quantity;
      lineExisting.paidCents = Math.min(lineExisting.paidCents, linePaidCents);
    } else {
      campaignLines.push({
        productId: lineProductId,
        variantId: lineVariantId,
        qty: quantity,
        listCents: lineListOk ? Math.round(campaignVariant.listPrice * 100) : linePaidCents,
        paidCents: linePaidCents,
        promoActive: lineListOk && campaignVariant.promoActive === true,
        stock: lineStock,
        displayName: campaignDisplayName(product, campaignVariant)
      });
    }
  }

  // Black Cat Friday: extra discount in integer cents. Any failure = no campaign
  // discount and the payment continues at normal prices; only per-order limits reject.
  let campaignExtraCents = 0;
  let campaignWindowOpen = false;
  let campaignViolation = null;
  if (campaign) {
    try {
      const campaignNowMs = Date.now();
      campaignWindowOpen = campaign.isActive(campaignConfig, campaignNowMs) === true;
      const campaignResult = campaign.compute({ config: campaignConfig, nowMs: campaignNowMs, lines: campaignLines });
      if (campaignResult && campaignResult.ok === true) {
        if (Array.isArray(campaignResult.violations) && campaignResult.violations.length > 0) {
          campaignViolation = campaignResult.violations[0];
        } else if (campaignResult.active === true && Number.isInteger(campaignResult.extraCents) && campaignResult.extraCents > 0) {
          campaignExtraCents = campaignResult.extraCents;
        }
      } else {
        logger.warn('Campaign compute failed, no campaign discount', { error: campaignResult && campaignResult.error });
      }
    } catch (err) {
      logger.error('Campaign compute threw, no campaign discount', { error: err && err.message });
      campaignExtraCents = 0;
      campaignViolation = null;
    }
  }
  if (campaignViolation) {
    let campaignMessage = 'One item in your cart is over the Black Cat Friday limit per order. Please lower the quantity. Go back to your cart.';
    if (campaignViolation.code === 'CAP_EXCEEDED') {
      campaignMessage = `Black Cat Friday deals are limited to ${campaignViolation.allowed} per item in each order. Please lower the quantity. Go back to your cart.`;
    } else if (campaignViolation.code === 'STOCK_EXCEEDED') {
      const violLine = campaignLines.find(l => l.productId === campaignViolation.productId && l.variantId === campaignViolation.variantId);
      const violName = (violLine && violLine.displayName) || '';
      campaignMessage = campaignViolation.allowed > 0
        ? (violName
          ? `Only ${campaignViolation.allowed} left of ${violName}. Please lower the quantity in your cart.`
          : `Only ${campaignViolation.allowed} left of one of the Black Cat Friday deals in your cart. Please lower the quantity. Go back to your cart.`)
        : (violName
          ? `${violName} has just sold out. Please remove it from your cart.`
          : 'One of the Black Cat Friday deals in your cart just sold out. Please remove it. Go back to your cart.');
    } else if (campaignViolation.code === 'BUNDLE_CAP_EXCEEDED') {
      campaignMessage = `Black Cat Friday set deals are limited to ${campaignViolation.allowed} per order. Please lower the quantity. Go back to your cart.`;
    }
    const campaignErr = new Error(campaignMessage);
    campaignErr.code = 'CAMPAIGN_LIMIT';
    throw campaignErr;
  }

  // Calculate shipping from backend (free-shipping threshold on the subtotal before discounts, same as coupons)
  const shippingOut = {};
  const shipping = calculateShipping(subtotal, shippingAddress, shippingOut);

  // ═══════════════════════════════════════════════════════════════
  // VALIDATE AND APPLY DISCOUNT (server-side verification)
  // ═══════════════════════════════════════════════════════════════
  let discount = null;
  // Code as resolved by Stripe (promotion code or coupon id), never the raw client input.
  let validatedCouponCode = '';
  if (campaignExtraCents > 0) {
    discount = campaignExtraCents / 100;
    validatedCouponCode = campaignConfig.label;
  }

  if (couponCode && Number(clientDiscount) > 0 && !campaignWindowOpen) {
    try {
      // Try promotion code first
      const promotions = await stripe.promotionCodes.list({
        code: String(couponCode).toUpperCase(),
        active: true,
        limit: 1
      });

      let coupon = null;
      let promoCode = null;
      if (promotions && promotions.data && promotions.data.length > 0) {
        promoCode = promotions.data[0];
        coupon = promoCode.coupon;
      } else {
        try {
          coupon = await stripe.coupons.retrieve(couponCode);
        } catch (err) {
          // coupon not found
          coupon = null;
        }
      }

      if (coupon) {
        const _upperCode = String(couponCode).toUpperCase();
        validatedCouponCode = promoCode ? promoCode.code : coupon.id;
        let couponRejected = false;
        if (!coupon.valid || (coupon.redeem_by && Date.now() / 1000 > coupon.redeem_by)) {
          logger.warn('Coupon rejected: expired or invalid', { code: _upperCode });
          couponRejected = true;
        }
        if (!couponRejected && coupon.max_redemptions && coupon.times_redeemed >= coupon.max_redemptions) {
          logger.warn('Coupon rejected: max redemptions reached', { code: _upperCode });
          couponRejected = true;
        }
        if (!couponRejected && promoCode && promoCode.metadata && promoCode.metadata.restricted_email) {
          const _restrictedEmail = promoCode.metadata.restricted_email.toLowerCase().trim();
          if ((customerEmail || '').toLowerCase().trim() !== _restrictedEmail) {
            logger.warn('Coupon rejected: email restriction failed', { code: _upperCode });
            couponRejected = true;
          }
        }
        if (couponRejected) {
          discount = 0;
        }

        // Optional first-order check via coupon metadata
        const firstOrderOnly = coupon.metadata && coupon.metadata.first_order_only === 'true';
        if (firstOrderOnly && customerEmail) {
          try {
            const INTERNAL_URL = process.env.INTERNAL_API_URL || 'https://ei-internal-production.up.railway.app';
            const checkRes = await fetch(
              `${INTERNAL_URL}/api/sales/website/has-orders?email=${encodeURIComponent(customerEmail)}`,
              {
                headers: { 'x-webhook-secret': process.env.INTERNAL_WEBHOOK_SECRET || '' },
                signal: AbortSignal.timeout(3000)
              }
            );
            if (checkRes.ok) {
              const checkData = await checkRes.json();
              if (checkData.has_orders) discount = 0;
            }
          } catch (err) {
            logger.warn('First-order check failed', err && err.message);
          }
        }

        // Calculate discount amount based on coupon
        if (discount === null || discount === undefined) {
          if (coupon.percent_off) {
            discount = subtotal * (coupon.percent_off / 100);
          } else if (coupon.amount_off) {
            discount = (coupon.amount_off || 0) / 100; // amount_off in cents
          }
          // Clamp, then round to cents the same way validate-coupon does
          discount = Number(Math.min(Number(discount || 0), subtotal).toFixed(2));
        }
      }
    } catch (err) {
      logger.warn('Coupon validation error', err && err.message);
      discount = 0;
    }
  }

  // Fallback: do not trust clientDiscount unless coupon validated; discount already calculated
  // Calculate VAT as informational only (prices include VAT)
  const subtotalAfterDiscount = subtotal - discount;
  const VAT_RATE = 0.23;
  // VAT portion (reverse-rate) calculated on subtotal after discount — do not add VAT on top
  const vat = subtotalAfterDiscount - (subtotalAfterDiscount / (1 + VAT_RATE));

  // Final total: subtotal after discount + shipping (VAT already included in product prices)
  const total = subtotalAfterDiscount + shipping;

  return {
    subtotal: parseFloat(subtotal.toFixed(2)),
    shipping: parseFloat(shipping.toFixed(2)),
    shippingMethodCharged: shippingOut.method,
    discount: parseFloat((discount || 0).toFixed(2)),
    // Empty when the coupon was rejected or produced no discount
    couponCode: discount > 0 ? validatedCouponCode : '',
    // Black Cat Friday extra (already included in discount); label only when it applied
    campaignExtra: parseFloat((campaignExtraCents / 100).toFixed(2)),
    campaignLabel: campaignExtraCents > 0 ? campaignConfig.label : '',
    vat: parseFloat(vat.toFixed(2)),
    total: parseFloat(total.toFixed(2)),
    itemVariantIds
  };
}

module.exports = async function handler(req, res) {
  // CORS headers
  const ALLOWED_ORIGINS = [
    'https://electricink.ie',
    'https://www.electricink.ie',
    'http://localhost:3000',
    'http://127.0.0.1:3000'
  ];
  const origin = req.headers.origin;
  const allowedOrigin = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');

  // Handle OPTIONS (preflight)
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // Only allow POST
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // Zod schema de validação
  const shippingAddressSchema = z.object({
    line1:       z.string().max(200).optional(),
    line2:       z.string().max(200).optional(),
    city:        z.string().max(100).optional(),
    state:       z.string().max(100).optional(),
    postalCode:  z.string().max(20).optional(),
    country:     z.string().max(2).optional(),
    phone:       z.string().max(30).optional(),
    phoneNumber: z.string().max(30).optional(),
    firstName:   z.string().max(100).optional(),
    lastName:    z.string().max(100).optional(),
    method:      z.enum(['standard', 'pickup', 'same-day']).optional(),
  }).optional();

  // Client-supplied metadata. Only the keys consumed downstream are typed/length
  // checked here; the allowed set stays exactly the one the metadata whitelist
  // below already uses. 500 chars is Stripe's own cap for a metadata value;
  // `phone` follows the tighter limit already used by shippingAddressSchema.
  // Unknown keys pass through untouched (the frontend sends a numeric
  // `items_count`) and are dropped later by the whitelist anyway.
  const metadataSchema = z.object({
    customer_email: z.string().max(500).optional(),
    email:          z.string().max(500).optional(),
    customer_name:  z.string().max(500).optional(),
    name:           z.string().max(500).optional(),
    phone:          z.string().max(30).optional(),
  }).passthrough().nullish();

  const checkoutSchema = z.object({
    items: z.array(
      z.object({
        id: z.string().min(1, 'Product ID required').max(200, 'Product ID too long'),
        quantity: z.number().int().positive().max(100, 'Max 100 units per product'),
        variant: z.string().optional(),
        // Require Stripe price id provided by frontend
        stripe_price_id: z.string().min(1, 'Stripe price ID required')
      })
    ).min(1, 'Cart cannot be empty').max(50, 'Max 50 different products'),
    shippingMethod: z.enum(['standard', 'pickup', 'same-day'], {
      errorMap: () => ({ message: 'Invalid shipping method' })
    }),
    email: z.string().email('Invalid email').optional(),
    name: z.string().min(2).max(100).optional(),
    shippingAddress: shippingAddressSchema,
    metadata: metadataSchema
  });

  let items, shippingMethod, metadata, shippingAddress;
  try {
    // Aceitar ambos formatos: { items: [...] } (server) ou { cartItems: [...] } (frontend)
    const rawItems = req.body.items || req.body.cartItems;
    if (!rawItems || !Array.isArray(rawItems) || rawItems.length === 0) {
      return res.status(400).json({ error: 'Invalid request data', details: [{ field: 'items', message: 'Cart cannot be empty' }] });
    }
    const payload = {
      items: rawItems,
      shippingMethod: req.body.shippingMethod || (req.body.shippingAddress && req.body.shippingAddress.method) || 'standard',
      customer_email: req.body.customer_email || req.body.email || (req.body.metadata && req.body.metadata.customer_email),
      name: req.body.name || (req.body.metadata && req.body.metadata.customer_name),
      // Included so `shippingAddressSchema` actually runs — without this key the schema
      // was declared but never exercised, letting a malformed postalCode reach
      // calculateShipping() and throw on .trim() instead of returning a clean 400.
      shippingAddress: req.body.shippingAddress,
      metadata: req.body.metadata
    };

    // Validação robusta do input usando o payload normalizado
    const validatedData = checkoutSchema.parse(payload);
    items = validatedData.items;
    shippingMethod = validatedData.shippingMethod;
    metadata = validatedData.metadata || {};
    // Spread from req.body, not validatedData: the schema strips unknown keys, and the
    // downstream Stripe `shipping` block still falls back to the legacy `address`,
    // `address2` and `postal_code` spellings that the schema does not declare.
    shippingAddress = { ...(req.body.shippingAddress || {}), method: shippingMethod };
  } catch (error) {
    if (error instanceof z.ZodError) {
      const zodErrors = Array.isArray(error.issues ?? error.errors) ? (error.issues ?? error.errors) : [];
      logger.warn('Invalid request data', { errors: zodErrors });
      return res.status(400).json({
        error: 'Invalid request data',
        details: zodErrors.map(e => ({
          field: Array.isArray(e.path) ? e.path.join('.') : '',
          message: e.message || 'Invalid value'
        }))
      });
    }
    logger.error('Unexpected error during validation', error);
    return res.status(500).json({ error: 'Internal server error' });
  }

  try {
    // Debug logging (sanitized)
    // Use a single literal for the log message so it appears once in the file
    const BACKEND_RECEIVED = 'Backend received';
    // Log detailed info in development, summarized info in production
    if (process.env.NODE_ENV === 'development') {
      logger.info(BACKEND_RECEIVED, {
        items: items.map(item => ({ id: item.id, quantity: item.quantity })),
        shippingMethod,
        availableProducts: Object.keys(stripeProducts).length
      });
    } else {
      logger.info(BACKEND_RECEIVED, {
        itemsCount: items.length,
        shippingMethod
      });
    }

    // Rate limiting (per IP) — in-memory only, resets on cold start
    try {
      // On Vercel, x-real-ip is set by infrastructure and is not client-spoofable.
      // x-forwarded-for is used as fallback but validated against IPv4/IPv6 format
      // to prevent attackers from forging arbitrary keys.
      const rawIp = req.headers['x-real-ip']
        || (req.headers['x-forwarded-for'] ? req.headers['x-forwarded-for'].split(',')[0].trim() : null)
        || (req.socket && req.socket.remoteAddress)
        || 'unknown';
      const ip = /^[\w.:[\]-]{3,45}$/.test(rawIp) ? rawIp : 'unknown';
      const rateKey = `ip_${ip}`;
      const rl = await checkRateLimit(rateKey);
      if (!rl.allowed) {
        const retryAfter = rl.resetAt ? Math.ceil((new Date(rl.resetAt).getTime() - Date.now()) / 1000) : 60;
        return res.status(429).json({ error: 'Too many requests', retryAfter });
      }
    } catch (e) {
      logger.error('Rate limit check failed, allowing request', e);
    }

    // Improved error handling
    try {
      const crypto = require('crypto');
      const totals = await validateAndCalculateTotal(
        items,
        shippingAddress,
        req.body.couponCode || req.body.coupon || null,
        Number(req.body.discount || 0),
        req.body.customer_email || req.body.email || (req.body.metadata && req.body.metadata.customer_email) || ''
      );
      logger.info('Backend price validation passed', {
        subtotal: totals.subtotal,
        shipping: totals.shipping,
        vat: totals.vat,
        total: totals.total
      });

      // Gera hash único baseado nos itens + shipping + timestamp arredondado (5 min)
      const cartHash = crypto
        .createHash('sha256')
        .update(JSON.stringify({
          items: items.map(i => ({ id: i.id, qty: i.quantity })),
          shipping: shippingAddress?.method,
          coupon: req.body.couponCode || req.body.coupon || '',
          total: totals.total,
          timestamp: Math.floor(Date.now() / 300000) // 5 minutos
        }))
        .digest('hex');
      const emailHash = crypto.createHash('sha256').update(req.body.customer_email || req.body.email || (metadata && metadata.customer_email) || 'guest').digest('hex').substring(0, 8);
      const idempotencyKey = `pi_${emailHash}_${cartHash}`;

      // Build a sanitized metadata object (whitelist) to avoid client-side injection
      const incomingMetadata = req.body.metadata || {};
      // Build compact items JSON — Stripe metadata values are capped at 500 chars.
      // Split whole items, in order, into chunks of up to 490 chars each:
      // keys items, items_2, items_3, ... (the webhook joins them back). Never truncates.
      const ITEMS_METADATA_MESSAGE = 'Your cart is too large to process as one order. Please split it into smaller orders and try again.';
      const buildItemsMeta = (itemsArr) => {
        const chunks = [];
        let current = [];
        itemsArr.forEach((it, i) => {
          const entry = { id: it.id, v: totals.itemVariantIds[i] || '', q: it.quantity };
          if (JSON.stringify([entry]).length > 490) {
            const itemErr = new Error(ITEMS_METADATA_MESSAGE);
            itemErr.code = 'ITEMS_METADATA_LIMIT';
            itemErr.reason = 'item_over_490_chars';
            throw itemErr;
          }
          if (current.length > 0 && JSON.stringify([...current, entry]).length > 490) {
            chunks.push(current);
            current = [];
          }
          current.push(entry);
        });
        if (current.length > 0) chunks.push(current);
        const out = { items: '[]' };
        chunks.forEach((chunk, n) => {
          out[n === 0 ? 'items' : `items_${n + 1}`] = JSON.stringify(chunk);
        });
        return out;
      };

      const metadataSanitized = {
        // allow only minimal, non-sensitive fields from client
        customer_email: incomingMetadata.customer_email || incomingMetadata.email || '',
        customer_name: incomingMetadata.customer_name || incomingMetadata.name || '',
        // Store compact items representation — items, items_2, ... each under Stripe's 500-char value limit
        ...buildItemsMeta(items),
        subtotal_cents: String(Math.round(totals.subtotal * 100)),
        shipping_cents: String(Math.round(totals.shipping * 100)),
        // Include phone as a safety backup (also set structured `shipping` on PaymentIntent)
        phone: (shippingAddress && (shippingAddress.phone || shippingAddress.phoneNumber)) || incomingMetadata.phone || '',
        backend_validated: 'true'
      };
      metadata = metadataSanitized;

      const shippingMethodCharged = totals.shippingMethodCharged || shippingMethod;

      const paymentIntentMetadata = {
        ...metadata,
        shipping_method: shippingMethodCharged,
        // Only when the charged method differs from the requested one
        // (e.g. 'same-day' outside D01-D08 or after the 2PM cutoff).
        ...(shippingMethodCharged !== shippingMethod ? { requested_shipping_method: shippingMethod } : {}),
        subtotal: totals.subtotal.toFixed(2),
        shipping: totals.shipping.toFixed(2),
        vat: totals.vat.toFixed(2),
        items_count: items.length,
        backend_validated: 'true', // Security flag
        coupon_code: totals.couponCode || '',
        discount_amount: String(Number(totals.discount || 0).toFixed(2))
      };
      // Stripe allows at most 50 metadata keys: reject before any PaymentIntent is created
      if (Object.keys(paymentIntentMetadata).length > 50) {
        const keysErr = new Error(ITEMS_METADATA_MESSAGE);
        keysErr.code = 'ITEMS_METADATA_LIMIT';
        keysErr.reason = 'over_50_metadata_keys';
        throw keysErr;
      }

      const paymentIntent = await stripe.paymentIntents.create({
        amount: Math.round(totals.total * 100), // Convert to cents
        currency: 'eur',
        // Include shipping on the PaymentIntent so webhooks can read a structured
        // address from `paymentIntent.shipping` (preferred over metadata parsing).
        shipping: {
          name: metadata.customer_name || req.body.name || `${(shippingAddress.firstName || '')} ${(shippingAddress.lastName || '')}`.trim(),
          phone: shippingAddress.phone || metadata.phone || '',
          address: {
            line1: shippingAddress.line1 || shippingAddress.address || '',
            line2: shippingAddress.line2 || shippingAddress.address2 || '',
            city: shippingAddress.city || '',
            state: shippingAddress.state || '',
            postal_code: shippingAddress.postalCode || shippingAddress.postal_code || '',
            country: shippingAddress.country || ''
          }
        },
        metadata: paymentIntentMetadata,
        automatic_payment_methods: {
          enabled: true,
        },
      }, {
        idempotencyKey: idempotencyKey
      });

      return res.status(200).json({
        clientSecret: paymentIntent.client_secret,
        paymentIntentId: paymentIntent.id,
        calculatedTotals: totals // Send back for frontend verification
      });
    } catch (error) {
      // Black Cat Friday per-order limit: customer-facing 400, logged without customer data
      if (error && error.code === 'CAMPAIGN_LIMIT') {
        logger.warn('Campaign limit rejected', { message: error.message });
        return res.status(400).json({ error: error.message });
      }
      // Items do not fit Stripe metadata limits: customer-facing 400, logged without customer data
      if (error && error.code === 'ITEMS_METADATA_LIMIT') {
        logger.warn('Items metadata over Stripe limits, rejected', { reason: error.reason, itemsCount: items.length });
        return res.status(400).json({ error: error.message });
      }
      captureException(error, {
        endpoint: 'create-payment-intent',
        context: { itemsCount: Array.isArray(items) ? items.length : 0 }
      });
      logger.error('Error creating payment intent', error.message);
      if (error.message.includes('Invalid')) {
        return res.status(400).json({ error: 'Invalid payment details. Please check your information and try again.' });
      }
      return res.status(500).json({ error: 'Failed to create payment intent' });
    }
  } catch (error) {
    captureException(error, {
      endpoint: 'create-payment-intent',
      context: { itemsCount: Array.isArray(req.body?.items || req.body?.cartItems) ? (req.body.items || req.body.cartItems).length : 0 }
    });
    logger.error('Error processing request', error.message);
    return res.status(500).json({ error: 'Internal server error' });
  }
}
