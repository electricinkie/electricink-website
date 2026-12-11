const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY, { apiVersion: '2023-10-16' });
const logger = { info: console.log, warn: console.warn, error: console.error, debug: console.log };
const { resolveCoupon } = require('../lib/coupon');

// Black Cat Friday campaign: lib/campaign.js + campaign.config.json at the repo root
// (never api/lib, which .vercelignore excludes). Loaded defensively: any failure or an
// invalid config leaves campaign = null and coupons are validated as usual.
let campaign = null;
let campaignConfig = null;
try {
  const campaignLib = require('../lib/campaign');
  const campaignCfg = require('../campaign.config.json');
  const campaignCheck = campaignLib.validateConfig(campaignCfg);
  if (campaignCheck.ok) {
    campaign = campaignLib;
    campaignConfig = campaignCfg;
  } else {
    logger.error('Campaign disabled: invalid config', { errors: campaignCheck.errors });
  }
} catch (err) {
  logger.error('Campaign disabled: failed to load', { error: err && err.message });
}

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

module.exports = async (req, res) => {
  // ═══════════════════════════════════════════════════════════
  // CORS HEADERS
  // ═══════════════════════════════════════════════════════════
  const allowedOrigins = [
    'https://electricink.ie',
    'https://www.electricink.ie'
  ];
  const origin = req.headers.origin;
  if (allowedOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  } else {
    res.setHeader('Access-Control-Allow-Origin', 'https://electricink.ie');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // ═══════════════════════════════════════════════════════════
  // VALIDATE INPUT
  // ═══════════════════════════════════════════════════════════
  const rawIp = req.headers['x-real-ip']
    || (req.headers['x-forwarded-for'] ? req.headers['x-forwarded-for'].split(',')[0].trim() : null)
    || (req.socket && req.socket.remoteAddress)
    || 'unknown';
  const ip = /^[\w.:[\]-]{3,45}$/.test(rawIp) ? rawIp : 'unknown';
  const rateKey = `coupon_${ip}`;
  try {
    const rl = await checkRateLimit(rateKey);
    if (!rl.allowed) {
      const retryAfter = rl.resetAt ? Math.ceil((new Date(rl.resetAt).getTime() - Date.now()) / 1000) : 60;
      return res.status(429).json({ error: 'Too many requests', retryAfter });
    }
  } catch (e) {
    logger.error('Rate limit check failed, allowing request', e);
  }
  try {
    const { code, email, subtotal } = req.body;
    
    if (!code || !email || subtotal === undefined) {
      return res.status(400).json({ 
        valid: false, 
        message: 'Code, email and subtotal are required' 
      });
    }

    const upperCode = code.trim().toUpperCase();
    logger.info('[COUPON] Validating', { code: upperCode, subtotal });

    // Black Cat Friday: no coupons while the campaign window is open (checked before
    // any Stripe call). If the campaign failed to load or isActive throws, carry on as usual.
    if (campaign) {
      let campaignWindowOpen = false;
      try {
        campaignWindowOpen = campaign.isActive(campaignConfig, Date.now()) === true;
      } catch (err) {
        logger.error('[COUPON] Campaign check failed, validating as usual', { error: err && err.message });
      }
      if (campaignWindowOpen) {
        logger.warn('[COUPON] Rejected: campaign window open', { code: upperCode });
        return res.json({ valid: false, message: 'Coupons cannot be combined with Black Cat Friday prices.' });
      }
    }

    // ═══════════════════════════════════════════════════════════
    // VALIDATE STRIPE PROMOTION CODE (rules in lib/coupon.js)
    // ═══════════════════════════════════════════════════════════
    
    const result = await resolveCoupon({ stripe, code: upperCode, email, subtotal });
    if (!result.ok) {
      logger.warn('[COUPON] Rejected', { code: upperCode, reason: result.reason, step: result.step, error: result.error });
      return res.json({ valid: false, message: result.message });
    }
    const { coupon, promoCode, discount: discountAmount } = result;
    const promoCodeId = promoCode.id;

    let discountType = '';
    let discountDisplay = '';
    
    if (coupon.percent_off) {
      discountType = 'percentage';
      discountDisplay = `${coupon.percent_off}% off`;
    } else if (coupon.amount_off) {
      discountType = 'fixed';
      discountDisplay = `€${(coupon.amount_off / 100).toFixed(2)} off`; // Stripe uses cents
    }
    
    logger.info('[COUPON] Valid', { code: upperCode, discount: discountAmount.toFixed(2), type: discountType });

    // ═══════════════════════════════════════════════════════════
    // RETURN SUCCESS
    // ═══════════════════════════════════════════════════════════
    
    return res.json({
      valid: true,
      coupon: {
        code: upperCode,
        id: coupon.id,
        promoCodeId: promoCodeId,
        type: discountType,
        percent_off: coupon.percent_off || null,
        amount_off: coupon.amount_off || null,
        name: coupon.name || upperCode
      },
      discount: discountAmount,
      discountDisplay: discountDisplay,
      message: `Coupon applied: ${discountDisplay}`
    });

  } catch (error) {
    logger.error('[COUPON] Validation error', error);
    return res.status(500).json({ 
      valid: false, 
      message: 'Error validating coupon' 
    });
  }
};
