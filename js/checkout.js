/**
 * CHECKOUT.JS - Electric Ink IE
 * Stripe Payment Integration
 * Handles checkout form validation and payment processing
 */

import { FREE_SHIPPING_THRESHOLD, SHIPPING_METHODS, INTERNAL_API_URL } from './constants.js';
// Auth removed - guest checkout only

// Debug flag - ativo apenas em localhost ou com ?debug=true
const DEBUG = typeof window !== 'undefined' && (
  window.location && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
);
const debugLog = (...args) => { if (DEBUG) console.log(...args); };

// ═══════════════════════════════════════════════════════════════
// COUPON STATE (global)
// ═══════════════════════════════════════════════════════════════
window.appliedCoupon = null;
window.appliedDiscount = 0;
(function() {
  'use strict';

  // ============================================
  // CONFIGURATION
  // ============================================
  
  // Stripe publishable key should be injected at build/runtime. Do NOT hardcode secrets here.
  const STRIPE_PUBLISHABLE_KEY = window.STRIPE_PUBLISHABLE_KEY;
  const PAYMENT_INTENT_URL = '/api/create-payment-intent';
  
  // ============================================
  // STATE
  // ============================================
  
  let stripe = null;
  let cardElement = null;
  let cart = [];
  let totals = {
    subtotal: 0,
    shipping: 0,
    discount: 0,
    discountPercent: 0,
    vat: 0,
    total: 0
  };
  
  let shippingMethod = 'standard'; // 'standard', 'same-day', 'pickup'
  // True while /api/validate-coupon is in flight; the submit waits for it so the total it
  // reads is the one the customer sees (the server still decides the price either way).
  let couponValidating = false;
  let couponValidationDone = Promise.resolve();
  // True while the Pay spinner is on: coupon changes are ignored so the total cannot move mid-payment.
  let submitting = false;
  // code|email of the last coupon attempt (typed, clicked, Enter or auto-apply); avoids retry loops.
  let lastCouponTried = '';
  // Method the server actually charged on the last create-payment-intent call.
  // It differs from shippingMethod when a same-day request no longer qualifies.
  let lastChargedShippingMethod = null;
  const VAT_RATE = 0.23; // 23% VAT for Ireland
  const STANDARD_RATE = 13.00; // Standard shipping rate
  const SAMEDAY_RATE = 14.99; // Same-day Dublin rate
  const PICKUP_RATE = 0; // Store pickup is free
  const SAMEDAY_CUTOFF_HOUR = 14; // 2 PM cutoff for same-day
  
  // Dublin Central postcodes (D01-D08)
  const DUBLIN_CENTRAL_POSTCODES = ['D01', 'D02', 'D03', 'D04', 'D05', 'D06', 'D07', 'D08'];

  // ============================================
  // DOM ELEMENTS
  // ============================================
  
  const elements = {
    form: document.getElementById('checkoutForm'),
    cardElement: document.getElementById('card-element'),
    cardErrors: document.getElementById('card-errors'),
    submitBtn: document.getElementById('submitBtn'),
    buttonText: document.getElementById('button-text'),
    spinner: document.getElementById('spinner'),
    summaryItems: document.getElementById('summaryItems'),
    summarySubtotal: document.getElementById('summarySubtotal'),
    summaryShipping: document.getElementById('summaryShipping'),
    summaryVAT: document.getElementById('summaryVAT'),
    summaryTotal: document.getElementById('summaryTotal')
  };

  // Restore abandoned cart from email link if present
  async function restoreFromToken() {
    try {
      const params = new URLSearchParams(window.location.search);
      const token = params.get('restore');
      if (!token) return;
      const res = await fetch(`${INTERNAL_API_URL}/api/abandoned-cart/restore?token=${encodeURIComponent(token)}`);
      if (!res.ok) return;
      const data = await res.json();
      if (!data.items || !data.items.length) return;
      localStorage.setItem('electricink_cart', JSON.stringify(data.items));
      if (typeof updateCartCount === 'function') updateCartCount();
    } catch (e) {
      // swallow errors; restore is best-effort
      debugLog('restoreFromToken failed:', e);
    }
  }

  // ============================================
  // INITIALIZATION
  // ============================================
  
  async function init() {
    // Ensure init runs at least once per page load (helps with bfcache/back-button)
    try {
      const urlParams = new URLSearchParams(window.location.search);
      if (urlParams.get('force-init') !== 'true') {
        const newUrl = new URL(window.location);
        newUrl.searchParams.set('force-init', 'true');
        window.history.replaceState({}, '', newUrl);
      }
    } catch (e) {
      // ignore URL APIs failures
    }
    // Check if Stripe.js loaded
      if (typeof Stripe === 'undefined') {
      console.error('Stripe.js failed to load');
      if (window.toast) {
        window.toast.error('Payment system unavailable.');
      } else {
        showError('Payment system unavailable.');
      }
      return;
    }

    // Initialize Stripe
    try {
      if (!STRIPE_PUBLISHABLE_KEY) {
        console.error('❌ [CHECKOUT] Missing STRIPE_PUBLISHABLE_KEY - payment system unavailable');
        if (window.toast && typeof window.toast.error === 'function') {
          window.toast.error('Payment system is currently unavailable. Please try again later or contact support.');
        } else {
          alert('Payment system is currently unavailable. Please contact support.');
        }
        // Disable the submit button if present
        try {
          const submitBtnLocal = document.getElementById('submitBtn');
          if (submitBtnLocal) {
            submitBtnLocal.disabled = true;
            const btnText = document.getElementById('button-text');
            if (btnText) btnText.textContent = 'Payment Unavailable';
          }
        } catch (e) { /* ignore */ }
        return;
      }
      stripe = Stripe(STRIPE_PUBLISHABLE_KEY);
    } catch (error) {
      console.error('Stripe initialization error:', error);
      if (window.toast) {
        window.toast.error('Payment system error.');
      } else {
        showError('Payment system error.');
      }
      return;
    }

    // Attempt restore from token before loading cart
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get('restore')) {
        // Provide minimal UX feedback while restore is in progress
        try {
          setLoading(true);
          if (window.toast && typeof window.toast.info === 'function') {
            window.toast.info('Restoring cart...');
          }
        } catch (e) { /* ignore toast failures */ }

        await restoreFromToken();
      }
    } catch (e) {
      // Log restore detection/fetch errors for observability
      console.warn('Abandoned cart restore attempt failed:', e);
    } finally {
      // Ensure loading state is cleared
      try { setLoading(false); } catch (e) {}
    }

    // Load cart
    loadCart();

    
    // Check if cart has items
    if (cart.length === 0) {
      window.location.href = '/cart.html';
      return;
    }

    // Calculate totals (uses any discountPercent fetched earlier)
    calculateTotals();

    // META PIXEL: InitiateCheckout — disparado após totals calculados (value correcto)
    if (typeof fbq === 'function') {
      fbq('track', 'InitiateCheckout', {
        value: totals.total,
        currency: 'EUR'
      });
    }

    // Render order summary
    renderOrderSummary();

    // Black Cat Friday line (display only, async: the summary above stays as is if it fails)
    applyCampaignExtra();
    
    // Initialize Stripe Elements
    initializeStripeElements();
    
    // Initialize Express Checkout (Apple Pay / Google Pay)
    initExpressCheckout();
    
    // Setup shipping methods
    setupShippingMethods();
    
    // Setup discount code
    setupDiscountCode();
    
    // Apply the code typed next to the email once the email is valid
    autoApplyCouponOnEmail();

    // Setup form handler
    setupFormHandler();
    // Pré-preencher email do usuário logado (se houver) e bloquear edição
    try {
      // Attempt immediate fill (fast path)
      await prefillUserEmail();
      // Subscribe to auth state changes so the lock persists across refresh/navigation
      try {
        onAuthChange(async (user) => {
          try {
            await prefillUserEmail(user);
          } catch (e) {
            console.warn('onAuthChange -> prefillUserEmail failed:', e);
          }
        });
      } catch (e) {
        // ignore if onAuthChange not available
      }
    } catch (e) {
      // Se falhar, não bloqueará o checkout (guest continua editável)
      console.warn('prefillUserEmail failed:', e);
    }
  }

  // ============================================
  // CART MANAGEMENT
  // ============================================
  
  function loadCart() {
    try {
      const cartData = localStorage.getItem('electricink_cart');
      cart = cartData ? JSON.parse(cartData) : [];
    } catch (error) {
      console.error('Error loading cart:', error);
      cart = [];
    }
  }

  function calculateTotals() {
    // Calculate subtotal
    totals.subtotal = cart.reduce((sum, item) => {
      return sum + (item.price * item.quantity);
    }, 0);

    // Calculate discount: prefer server-validated coupon, fall back to account percent
    try {
      const accountPercent = Number(totals.discountPercent || 0);
      const accountDiscount = totals.subtotal * (accountPercent / 100);
      const couponDiscount = Number(window.appliedDiscount || 0);
      // Combine discounts but never exceed subtotal
      totals.discount = Math.min(accountDiscount + couponDiscount, totals.subtotal);
    } catch (e) {
      totals.discount = 0;
    }

    // Black Cat Friday replaces any coupon discount (the server ignores coupons in the window)
    if (campaignExtra > 0) totals.discount = Math.min(campaignExtra, totals.subtotal);

    // Get current shipping method
    const selectedMethod = document.querySelector('input[name="shippingMethod"]:checked');
    if (selectedMethod) {
      shippingMethod = selectedMethod.value;
    }

    // Calculate shipping based on method and subtotal
    if (shippingMethod === 'pickup') {
      totals.shipping = PICKUP_RATE;
    } else if (totals.subtotal >= FREE_SHIPPING_THRESHOLD) {
      // Free shipping above threshold (applies to all methods)
      totals.shipping = 0;
    } else {
      // Apply standard or same-day rate
      if (shippingMethod === 'same-day') {
        totals.shipping = SAMEDAY_RATE;
      } else {
        totals.shipping = STANDARD_RATE;
      }
    }

    // Calculate subtotal after discount
    const subtotalAfterDiscount = totals.subtotal - totals.discount;

    // VAT is informational (prices include VAT). Calculate VAT portion by reverse-rate
    // Do NOT add VAT on top of the subtotal — total remains subtotalAfterDiscount + shipping
    totals.vat = subtotalAfterDiscount - (subtotalAfterDiscount / (1 + VAT_RATE));

    // Calculate total (subtotal after discount + shipping). VAT is included in prices.
    totals.total = subtotalAfterDiscount + totals.shipping;
  }


  // ============================================
  // ORDER SUMMARY
  // ============================================
  
  function renderOrderSummary() {
    // Render items with images
    if (elements.summaryItems) {
      // Safe rendering using DOM APIs to prevent XSS (do not use innerHTML with user-controlled data)
      elements.summaryItems.innerHTML = '';
      cart.forEach(item => {
        const wrapper = document.createElement('div');
        wrapper.className = 'summary-item';

        const imgWrap = document.createElement('div');
        imgWrap.className = 'summary-item-image';
        const img = document.createElement('img');
        img.src = item.image || '/images/placeholder.jpg';
        img.alt = item.name || 'Product';
        imgWrap.appendChild(img);

        const details = document.createElement('div');
        details.className = 'summary-item-details';

        const nameDiv = document.createElement('div');
        nameDiv.className = 'summary-item-name';
        nameDiv.textContent = item.name || 'Item';

        if (item.variant) {
          const variantDiv = document.createElement('div');
          variantDiv.className = 'summary-item-variant';
          variantDiv.textContent = item.variant;
          details.appendChild(variantDiv);
        }

        const qtyDiv = document.createElement('div');
        qtyDiv.className = 'summary-item-quantity';
        qtyDiv.textContent = `Qty: ${item.quantity || 1}`;

        details.appendChild(nameDiv);
        details.appendChild(qtyDiv);

        const priceDiv = document.createElement('div');
        priceDiv.className = 'summary-item-price';
        priceDiv.textContent = `€${((item.price || 0) * (item.quantity || 1)).toFixed(2)}`;

        wrapper.appendChild(imgWrap);
        wrapper.appendChild(details);
        wrapper.appendChild(priceDiv);

        elements.summaryItems.appendChild(wrapper);
      });
    }

    // Show/hide free shipping notice
    const freeShippingNotice = document.getElementById('freeShippingNotice');
    if (freeShippingNotice) {
      if (totals.subtotal >= FREE_SHIPPING_THRESHOLD) {
        freeShippingNotice.style.display = 'flex';
      } else {
        freeShippingNotice.style.display = 'none';
      }
    }

    // Update totals
    if (elements.summarySubtotal) {
      elements.summarySubtotal.textContent = `€${totals.subtotal.toFixed(2)}`;
    }
    
    if (elements.summaryShipping) {
      elements.summaryShipping.textContent = totals.shipping === 0 
        ? 'FREE' 
        : `€${totals.shipping.toFixed(2)}`;
    }
    
    if (elements.summaryVAT) {
      elements.summaryVAT.textContent = `€${totals.vat.toFixed(2)}`;
    }
    
    if (elements.summaryTotal) {
      elements.summaryTotal.textContent = `€${totals.total.toFixed(2)}`;
    }

    // Pay button mirrors the summary total (display only; the server charges its own total).
    // Leave the "Payment Unavailable" state untouched.
    if (elements.buttonText && elements.buttonText.textContent !== 'Payment Unavailable') {
      elements.buttonText.textContent = `Pay €${totals.total.toFixed(2)}`;
    }

    // Update discount if element exists
    const discountElement = document.getElementById('summaryDiscount');
    const discountLine = document.getElementById('discountLine');
    if (discountElement && discountLine) {
      if (totals.discount > 0) {
        const discountLabel = discountLine.firstElementChild;
        if (discountLabel) discountLabel.textContent = campaignExtra > 0 ? CAMPAIGN_LINE_LABEL : 'Discount';
        discountElement.textContent = `-€${totals.discount.toFixed(2)}`;
        discountLine.style.display = 'flex';
      } else {
        discountLine.style.display = 'none';
      }
    }
  }

  // ============================================
  // EXPRESS CHECKOUT (APPLE PAY / GOOGLE PAY)
  // ============================================
  
  // Black Cat Friday window. Display only: the server decides the price.
  // One load of the lib and of the config per page load (the promise is kept and reused).
  const CAMPAIGN_WINDOW_TIMEOUT_MS = 3000;
  let campaignConfigPromise = null;
  function loadCampaignLib() {
    if (window.EI_CAMPAIGN) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = '/lib/campaign.js';
      s.onload = resolve;
      s.onerror = reject;
      document.head.appendChild(s);
    });
  }
  function loadCampaignConfig() {
    if (!campaignConfigPromise) {
      campaignConfigPromise = Promise.all([
        loadCampaignLib(),
        fetch('/campaign.config.json').then(r => { if (!r.ok) throw new Error('config'); return r.json(); })
      ]).then(([, config]) => {
        const lib = window.EI_CAMPAIGN;
        if (!lib || !lib.validateConfig(config).ok) throw new Error('config');
        return { lib, config };
      });
    }
    return campaignConfigPromise;
  }
  // Fail open: any failure, or no answer in 3 s, means "not open", so the Express button shows as before.
  // The race keeps a handler on the shared promise, so a late rejection is never unhandled.
  async function isCampaignWindowOpen() {
    let timer;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), CAMPAIGN_WINDOW_TIMEOUT_MS);
      });
      const { lib, config } = await Promise.race([loadCampaignConfig(), timeout]);
      return lib.isActive(config, Date.now()) === true;
    } catch (_) {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  // Black Cat Friday summary line. Display only: the server decides the price and charges it.
  // campaignExtra (euros) is never sent to the server (orderData sends window.appliedDiscount only).
  // One catalog fetch per page load: the promise is kept, and so is a failure (no retry).
  const CAMPAIGN_LINE_LABEL = 'Black Cat Friday';
  let campaignExtra = 0;
  let campaignRowsPromise = null;
  function loadCampaignRows() {
    if (!campaignRowsPromise) {
      campaignRowsPromise = fetch('/api/catalog?type=products')
        .then(r => { if (!r.ok) throw new Error('catalog'); return r.json(); })
        .then(rows => { if (!Array.isArray(rows)) throw new Error('catalog'); return rows; });
    }
    return campaignRowsPromise;
  }
  function grossCents(ex) { return Math.round(parseFloat((parseFloat(ex) * 1.23).toFixed(2)) * 100); }
  // Same lines the server builds (one per variant, quantities summed, lowest unit price).
  // Any doubt or failure leaves the summary exactly as it was: no line.
  async function applyCampaignExtra() {
    try {
      const { lib, config } = await loadCampaignConfig();
      if (!lib.isActive(config, Date.now())) return;
      const rows = await loadCampaignRows();
      const lines = [];
      for (const item of cart) {
        const itemId = String(item.id).replace(/_/g, '-');
        const row = rows.find(r => (r.variant_id ? r.id + '-' + r.variant_id : r.id) === itemId) || rows.find(r => r.id === itemId);
        const qty = Number(item.quantity);
        if (!row || !Number.isInteger(qty) || qty <= 0) return;
        const paidCents = grossCents(row.effective_price_ex);
        if (Math.round(Number(item.price) * 100) !== paidCents) return;
        const productId = row.id;
        const variantId = row.variant_id || row.id;
        const existing = lines.find(l => l.productId === productId && l.variantId === variantId);
        if (existing) {
          existing.qty += qty;
          existing.paidCents = Math.min(existing.paidCents, paidCents);
        } else {
          const stockNum = (row.stock === null || row.stock === undefined || row.stock === '') ? NaN : Number(row.stock);
          lines.push({
            productId, variantId, qty,
            listCents: grossCents(row.price_ex),
            paidCents,
            promoActive: row.promo_active === true,
            stock: Number.isInteger(stockNum) ? Math.max(0, stockNum) : null
          });
        }
      }
      const r = lib.compute({ config, nowMs: Date.now(), lines });
      if (!r.ok || !r.active || r.violations.length || !(r.extraCents > 0)) return;
      campaignExtra = r.extraCents / 100;
      calculateTotals();
      renderOrderSummary();
    } catch (_) {}
  }

  async function initExpressCheckout() {
    try {
      // Black Cat Friday: the wallet sheet would show the total without the campaign, so it is hidden in the window
      if (await isCampaignWindowOpen()) return;
      debugLog('🚀 Initializing Express Checkout...');
      debugLog('   Cart total:', totals.total);
      debugLog('   Cart subtotal:', totals.subtotal);
      
      // Determine initial shipping options based on subtotal
      const initialShippingOptions = getAvailableShippingOptions(totals.subtotal).map(opt => ({
        id: opt.id,
        label: opt.label,
        detail: opt.detail,
        amount: opt.amount
      }));
      
      // Check if free shipping threshold met
      // Use canonical threshold from constants
      const freeShippingThreshold = FREE_SHIPPING_THRESHOLD;
      const qualifiesForFreeShipping = totals.subtotal >= freeShippingThreshold;
      
      // Calculate initial shipping using the first available option (or fallback)
      let initialShipping = initialShippingOptions.length ? initialShippingOptions[0].amount : (qualifiesForFreeShipping ? 0 : 1300);
      let initialTotal = Math.round((totals.subtotal - (totals.discount || 0) + (initialShipping / 100)) * 100);
      
      debugLog('   Free shipping?', qualifiesForFreeShipping);
      debugLog('   Initial shipping:', initialShipping / 100);
      debugLog('   Initial total:', initialTotal / 100);
      
      // Last total handed to the wallet sheet, in cents (compared with the server total before confirming)
      let sheetTotalCents = initialTotal;
      
      // Create Payment Request with shipping support
      const paymentRequest = stripe.paymentRequest({
        country: 'IE',
        currency: 'eur',
        total: {
          label: 'Electric Ink',
          amount: initialTotal,
        },
        requestPayerName: true,
        requestPayerEmail: true,
        requestPayerPhone: true,
        requestShipping: true, // ✅ REQUEST SHIPPING ADDRESS
        shippingOptions: initialShippingOptions,
      });

      // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
      // EVENT: Shipping Address Change (detect Dublin for Same-Day)
      // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
      paymentRequest.on('shippingaddresschange', async (ev) => {
        debugLog('📍 Shipping address changed:', ev.shippingAddress);
        
        const postalCode = ev.shippingAddress.postalCode;
        const isDublinCentral = postalCode && /^D0[1-8]/.test(postalCode.toUpperCase());
        
        debugLog('   Postal code:', postalCode);
        debugLog('   Dublin Central?', isDublinCentral);
        
        // Build shipping options based on address, then filter by subtotal rules
        const baseOptions = getAvailableShippingOptions(totals.subtotal);
        let shippingOptions = [];

        // Add standard if available
        if (baseOptions.some(o => o.id === 'standard')) {
          shippingOptions.push({ id: 'standard', label: 'An Post Express (1-3 working days)', detail: 'Tracked, Ireland-wide delivery', amount: 1300 });
        }

        // Add Same-Day only if baseOptions includes it and address qualifies
        if (baseOptions.some(o => o.id === 'same-day') && isDublinCentral) {
          if (isBeforeCutoff()) { // 2PM Dublin time
            shippingOptions.unshift({ id: 'same-day', label: 'Same-Day Delivery (Order by 2PM)', detail: 'Dublin Central (D01-D08) - Today!', amount: 1499 });
          }
        }

        // Add pickup if available
        if (baseOptions.some(o => o.id === 'pickup')) {
          shippingOptions.push({ id: 'pickup', label: 'Store Pickup', detail: 'FREE - Collect from our Dublin location', amount: 0 });
        }

        // If subtotal qualifies for free shipping (i.e., only pickup in UI), ensure amounts are zeroed
        let shippingAmount = shippingOptions.length ? shippingOptions[0].amount : 0;
        if (totals.subtotal >= FREE_SHIPPING_THRESHOLD) {
          shippingAmount = 0;
          shippingOptions = shippingOptions.map(opt => ({ ...opt, amount: 0, detail: opt.id === 'pickup' ? opt.detail : `FREE - Orders over €${FREE_SHIPPING_THRESHOLD}` }));
        }
        
        const newTotal = Math.round((totals.subtotal - (totals.discount || 0) + (shippingAmount / 100)) * 100);
        
        debugLog('   Updated shipping options:', shippingOptions.length);
        debugLog('   Shipping amount:', shippingAmount / 100);
        debugLog('   New total:', newTotal / 100);
        
        sheetTotalCents = newTotal;
        ev.updateWith({
          status: 'success',
          shippingOptions: shippingOptions,
          total: {
            label: 'Electric Ink',
            amount: newTotal,
          },
        });
      });

      // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
      // EVENT: Shipping Option Change (recalculate total)
      // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
      paymentRequest.on('shippingoptionchange', async (ev) => {
        debugLog('🚚 Shipping option changed:', ev.shippingOption);
        
        const selectedOption = ev.shippingOption;
        let shippingAmount = selectedOption.amount;
        
        // Apply free shipping threshold
        if (totals.subtotal >= FREE_SHIPPING_THRESHOLD) {
          shippingAmount = 0;
        }
        
        const newTotal = Math.round((totals.subtotal - (totals.discount || 0) + (shippingAmount / 100)) * 100);
        
        debugLog('   Selected option:', selectedOption.id);
        debugLog('   Shipping amount:', shippingAmount / 100);
        debugLog('   New total:', newTotal / 100);
        
        sheetTotalCents = newTotal;
        ev.updateWith({
          status: 'success',
          total: {
            label: 'Electric Ink',
            amount: newTotal,
          },
        });
      });

      // Create Payment Request Button Element
      // NOTE: must not be named `elements` — that would shadow the module-level
      // DOM `elements` map used by the paymentmethod handler below
      const prStripeElements = stripe.elements();
      const prButton = prStripeElements.create('paymentRequestButton', {
        paymentRequest: paymentRequest,
        style: {
          paymentRequestButton: {
            type: 'default',
            theme: 'dark',
            height: '48px',
          },
        },
      });

      // The sheet keeps the amounts it was last given: refresh them with the on-screen totals
      // (coupon, server values) every time the button is pressed. update() must be synchronous here.
      prButton.on('click', () => {
        const shippingOptions = getAvailableShippingOptions(totals.subtotal);
        sheetTotalCents = Math.round((totals.subtotal - (totals.discount || 0) + (shippingOptions[0].amount / 100)) * 100);
        paymentRequest.update({
          total: { label: 'Electric Ink', amount: sheetTotalCents },
          shippingOptions: shippingOptions,
        });
      });

      debugLog('✅ Payment Request created, checking availability...');

      debugLog("🔍 Checking Payment Request availability...");

      // Check if Payment Request is available (Apple Pay / Google Pay)
      const canMakePayment = await paymentRequest.canMakePayment();

      debugLog("✅ Payment Request result:", canMakePayment);

      if (canMakePayment) {
        debugLog("✅ Payment method disponível:", canMakePayment.applePay ? "Apple Pay" : canMakePayment.googlePay ? "Google Pay" : "Outro");
        debugLog('✅ Express Checkout available! Showing buttons...');
        
        // Show Express Checkout container
        const container = document.getElementById('expressCheckoutContainer');
        if (container) {
          container.style.display = 'block';
          debugLog('   Container displayed');
        }
        
        // Mount Payment Request Button
        prButton.mount('#payment-request-button');
        debugLog('   Payment button mounted');
        
        // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
        // Shared completion logic — called after both direct and 3DS success
        // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
        async function finishExpressOrder(ev, paymentIntentId) {
          const shippingAddress = ev.shippingAddress;
          const fullAddress = [
            shippingAddress.addressLine[0],
            shippingAddress.addressLine[1],
            shippingAddress.city,
            shippingAddress.postalCode,
            shippingAddress.country
          ].filter(Boolean).join(', ');

          const orderInfo = {
            paymentIntentId: paymentIntentId,
            amount: totals.total,
            currency: 'eur',
            email: ev.payerEmail,
            name: ev.payerName,
            phone: ev.payerPhone || 'N/A',
            date: new Date().toISOString(),
            items: cart,
            totals: {
              subtotal: totals.subtotal,
              shipping: ev.shippingOption.amount / 100,
              shippingText: ev.shippingOption.label,
              vat: totals.vat,
              total: totals.total
            },
            shipping: {
              firstName: ev.payerName.split(' ')[0] || '',
              lastName: ev.payerName.split(' ').slice(1).join(' ') || '',
              address: shippingAddress.addressLine[0] || '',
              address2: shippingAddress.addressLine[1] || '',
              city: shippingAddress.city || '',
              postalCode: shippingAddress.postalCode || '',
              country: shippingAddress.country || 'IE',
              phone: ev.payerPhone || 'N/A',
              method: ev.shippingOption.id,
              fullAddress: fullAddress
            }
          };

          localStorage.setItem('electricink_last_order', JSON.stringify(orderInfo));
          localStorage.removeItem('electricink_cart');
          localStorage.removeItem('electricink_saved_coupon');

          if (typeof fbq === 'function') {
            fbq('track', 'Purchase', {
              value: totals.total,
              currency: 'EUR',
              transaction_id: paymentIntentId
            });
          }

          setTimeout(() => {
            window.location.href = `/success.html?payment_intent=${paymentIntentId}`;
          }, 100);
        }

        // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
        // EVENT: Payment Method (complete payment)
        // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
        paymentRequest.on('paymentmethod', async (ev) => {
          debugLog('💳 Express payment initiated...');
          debugLog('   Payer:', ev.payerName, ev.payerEmail);
          debugLog('   Shipping:', ev.shippingAddress);
          debugLog('   Shipping option:', ev.shippingOption);

          try {
            // Temporarily populate form fields with Payment Request data
            // so createPaymentIntent can read them (form may be empty in express flow)
            const _prevEmail     = elements.form.email?.value;
            const _prevFirstName = elements.form.firstName?.value;
            const _prevLastName  = elements.form.lastName?.value;
            const _prevPhone     = elements.form.phone?.value;
            if (elements.form.email     && !elements.form.email.value)     elements.form.email.value     = ev.payerEmail || '';
            if (elements.form.firstName && !elements.form.firstName.value) elements.form.firstName.value = ev.payerName ? ev.payerName.split(' ')[0] : '';
            if (elements.form.lastName  && !elements.form.lastName.value)  elements.form.lastName.value  = ev.payerName ? ev.payerName.split(' ').slice(1).join(' ') : '';
            if (elements.form.phone     && !elements.form.phone.value)     elements.form.phone.value     = ev.payerPhone || '';

            // Create payment intent — pass Apple Pay / Payment Request shipping data as override
            const clientSecret = await createPaymentIntent({
              method: ev.shippingOption && ev.shippingOption.id ? ev.shippingOption.id : shippingMethod,
              line1: ev.shippingAddress && ev.shippingAddress.addressLine ? ev.shippingAddress.addressLine[0] || '' : '',
              line2: ev.shippingAddress && ev.shippingAddress.addressLine ? ev.shippingAddress.addressLine[1] || '' : '',
              city: ev.shippingAddress ? ev.shippingAddress.city || '' : '',
              state: ev.shippingAddress ? ev.shippingAddress.region || '' : '',
              postalCode: ev.shippingAddress ? ev.shippingAddress.postalCode || '' : '',
              country: ev.shippingAddress ? ev.shippingAddress.country || '' : '',
              phone: ev.payerPhone || '',
              firstName: ev.payerName ? ev.payerName.split(' ')[0] : '',
              lastName: ev.payerName ? ev.payerName.split(' ').slice(1).join(' ') : ''
            });

            // Restore original form values
            if (elements.form.email)     elements.form.email.value     = _prevEmail     || elements.form.email.value;
            if (elements.form.firstName) elements.form.firstName.value = _prevFirstName || elements.form.firstName.value;
            if (elements.form.lastName)  elements.form.lastName.value  = _prevLastName  || elements.form.lastName.value;
            if (elements.form.phone)     elements.form.phone.value     = _prevPhone     || elements.form.phone.value;

            // Same-day refused by the server: close the sheet without charging
            const _requestedExpressMethod = ev.shippingOption && ev.shippingOption.id ? ev.shippingOption.id : shippingMethod;
            if (sameDayWasDowngraded(_requestedExpressMethod)) {
              ev.complete('fail');
              return;
            }

            // Server total differs from what the sheet showed: close the sheet without charging
            if (serverTotalChanged(sheetTotalCents)) {
              ev.complete('fail');
              return;
            }

            // Confirm payment — use handleActions:false for Payment Request (Google/Apple Pay)
            // then complete the event BEFORE handling any required actions
            const {error: confirmError, paymentIntent: confirmedIntent} = await stripe.confirmCardPayment(
              clientSecret,
              {payment_method: ev.paymentMethod.id},
              {handleActions: false}
            );

            if (confirmError) {
              // Report error
              console.error('❌ Express payment failed:', confirmError);
              ev.complete('fail');
              if (window.toast) {
                window.toast.error(confirmError.message);
              }
            } else if (confirmedIntent && confirmedIntent.status === 'requires_action') {
              const {error: actionError} = await stripe.handleCardAction(clientSecret);
              if (actionError) {
                ev.complete('fail');
                if (window.toast) window.toast.error(actionError.message);
              } else {
                ev.complete('success');
                debugLog('✅ Express payment succeeded after 3DS!');
                const paymentIntentId = clientSecret.split('_secret')[0];
                await finishExpressOrder(ev, paymentIntentId);
              }
            } else {
              ev.complete('success');
              debugLog('✅ Express payment succeeded!');
              const paymentIntentId = clientSecret.split('_secret')[0];
              await finishExpressOrder(ev, paymentIntentId);
            }
          } catch (error) {
            console.error('❌ Express checkout error:', error);
            ev.complete('fail');
            if (window.toast) {
              window.toast.error((error && error.userMessage) || 'Payment failed. Retry.', 8000);
            }
          }
        });
      } else {
        debugLog('⚠️ Express Checkout NOT available (no Apple/Google Pay on this device/browser)');
        // Express checkout not available, hide container
        const container = document.getElementById('expressCheckoutContainer');
        if (container) {
          container.style.display = 'none';
        }
      }
    } catch (error) {
      console.error('❌ Express checkout initialization error:', error);
      // Silently fail - regular checkout still works
    }
  }

  // ============================================
  // SHIPPING METHODS & DUBLIN DETECTION
  // ============================================
  
  /**
   * Check if postal code is Dublin Central (D01-D08)
   */
  function isDublinCentral(postalCode) {
    if (!postalCode) return false;
    const normalizedPostal = postalCode.trim().toUpperCase().replace(/\s/g, '');
    return DUBLIN_CENTRAL_POSTCODES.some(code => normalizedPostal.startsWith(code));
  }
  
  /**
   * Current hour in Dublin (0-23), whatever the visitor's own clock or time zone.
   * Same calculation as calculateShipping() in api/create-payment-intent.js.
   */
  function dublinHour() {
    try {
      return Number(new Date().toLocaleString('en-IE', { timeZone: 'Europe/Dublin', hour: 'numeric', hour12: false }));
    } catch (e) {
      return new Date().getHours();
    }
  }

  /**
   * Check if current time is before the 2 PM (Dublin) cutoff
   */
  function isBeforeCutoff() {
    return dublinHour() < SAMEDAY_CUTOFF_HOUR;
  }

  /**
   * After create-payment-intent: true when the customer picked same-day but the
   * server charged another method (cutoff passed or postcode outside D01-D08).
   * Switches the form to standard and tells the customer, so the payment is not
   * confirmed with a delivery they did not expect.
   */
  function sameDayWasDowngraded(requestedMethod) {
    if (requestedMethod !== 'same-day' || !lastChargedShippingMethod || lastChargedShippingMethod === 'same-day') {
      return false;
    }
    const standardRadio = document.getElementById('shipping-standard');
    if (standardRadio && !standardRadio.disabled) {
      standardRadio.checked = true;
    }
    shippingMethod = 'standard';
    updateShippingOptions();
    calculateTotals();
    renderOrderSummary();
    const msg = 'Same-day delivery is no longer available for this order (D01–D08, order by 2 PM). We switched it to standard delivery — please check the total and place your order again.';
    if (window.toast) {
      window.toast.error(msg, 8000);
    } else {
      showError(msg);
    }
    return true;
  }

  /**
   * After create-payment-intent: true when the server total differs from the total
   * the customer saw when they clicked. createPaymentIntent() has already put the
   * server values in the summary, so the next click pays the total on screen.
   */
  function serverTotalChanged(shownTotalCents) {
    const newTotalCents = Math.round(totals.total * 100);
    if (newTotalCents === shownTotalCents) return false;
    // Keep the server discount if something recalculates before the next click
    campaignExtra = totals.campaignExtra || 0;
    if (window.appliedCoupon && campaignExtra === 0) {
      window.appliedDiscount = totals.discount;
      if (totals.discount === 0) {
        // Server zeroed the coupon: release it but keep the typed text (a new email can retry)
        window.appliedCoupon = null;
        const zeroInput = document.getElementById('discountCode');
        const zeroBtn = document.getElementById('applyDiscountBtn');
        if (zeroInput) zeroInput.disabled = false;
        if (zeroBtn) {
          zeroBtn.disabled = false;
          zeroBtn.textContent = 'Apply';
        }
        showDiscountMessage('This code could not be applied to this order.', 'error');
      }
    }
    renderOrderSummary();
    const msg = `Your order total is now €${(newTotalCents / 100).toFixed(2)}. You have not been charged. Please check the summary and place your order again.`;
    if (window.toast) {
      window.toast.error(msg, 8000);
    } else {
      showError(msg);
    }
    return true;
  }

  /**
   * Return available shipping options based on subtotal.
   * Amounts are in cents (for Payment Request compatibility).
   */
  function getAvailableShippingOptions(subtotal) {
    const standardAmount = subtotal >= FREE_SHIPPING_THRESHOLD ? 0 : 1300;
    const allOptions = [
      { id: 'standard', label: 'An Post Express (1-3 working days)', detail: subtotal >= FREE_SHIPPING_THRESHOLD ? `Free delivery on orders over €${FREE_SHIPPING_THRESHOLD} (incl. VAT) — Ireland-wide` : 'Tracked, Ireland-wide delivery', amount: standardAmount },
      { id: 'same-day', label: 'Same-Day Delivery (Order by 2PM)', detail: 'Dublin Central (D01-D08)', amount: 1499 },
      { id: 'pickup', label: 'Store Pickup', detail: 'FREE - Collect from our Dublin location', amount: 0 }
    ];
    return allOptions;
  }
  
  /**
   * Update shipping options based on address
   */
  function updateShippingOptions() {
    const cityInput = document.getElementById('city');
    const postalInput = document.getElementById('postalCode');
    const sameDayOption = document.getElementById('sameDayOption');
    const sameDayRadio = document.getElementById('shipping-same-day');
    
    if (!sameDayOption || !sameDayRadio) return;
    
    const city = cityInput ? cityInput.value : '';
    const postal = postalInput ? postalInput.value : '';
    const subtotal = totals.subtotal || 0;

    // Determine which options should be available based on subtotal
    const available = getAvailableShippingOptions(subtotal).map(o => o.id);

    // Free-shipping notice (reuse existing element to avoid duplicate badges)
    const freeNotice = document.getElementById('freeShippingNotice');
    if (freeNotice) {
      const textSpan = freeNotice.querySelector('span');
      if (subtotal >= FREE_SHIPPING_THRESHOLD) {
        if (textSpan) textSpan.textContent = `Free shipping applied on orders over €${FREE_SHIPPING_THRESHOLD} (incl. VAT)`;
        freeNotice.style.display = 'flex';
      } else {
        freeNotice.style.display = 'none';
      }
    }
    
    // 🔍 DEBUG: Log valores para troubleshooting
    debugLog('🔍 DEBUG Same-Day check:', {
      city: city,
      postal: postal,
      isDublin: isDublinCentral(postal),
      beforeCutoff: isBeforeCutoff(),
      sameDayElementExists: !!sameDayOption
    });
    
    // Check if Dublin Central and before cutoff
    const isDublin = isDublinCentral(postal);
    const beforeCutoff = isBeforeCutoff();

    // STANDARD
    const standardLabel = document.getElementById('shipping-standard') ? document.getElementById('shipping-standard').closest('label') : null;
    const standardInput = document.getElementById('shipping-standard');
    if (standardLabel && standardInput) {
      if (available.includes('standard')) {
        standardLabel.style.display = '';
        standardInput.disabled = false;
      } else {
        standardLabel.style.display = 'none';
        standardInput.disabled = true;
      }
    }

    // SAME-DAY
    if (sameDayOption && sameDayRadio) {
      if (available.includes('same-day') && isDublin && beforeCutoff) {
        sameDayOption.style.display = 'block';
        sameDayRadio.disabled = false;
      } else {
        sameDayOption.style.display = 'none';
        sameDayRadio.disabled = true;
        if (sameDayRadio.checked) {
          const standardRadio = document.getElementById('shipping-standard');
          if (standardRadio && !standardRadio.disabled) {
            standardRadio.checked = true;
            shippingMethod = 'standard';
            calculateTotals();
            renderOrderSummary();
          }
        }
      }
    }

    // PICKUP
    const pickupLabel = document.getElementById('shipping-pickup') ? document.getElementById('shipping-pickup').closest('label') : null;
    const pickupInput = document.getElementById('shipping-pickup');
    if (pickupLabel && pickupInput) {
      if (available.includes('pickup')) {
        pickupLabel.style.display = '';
        pickupInput.disabled = false;
      } else {
        pickupLabel.style.display = 'none';
        pickupInput.disabled = true;
      }
    }
    // Update displayed prices to reflect free-shipping when applicable
    const isFree = subtotal >= FREE_SHIPPING_THRESHOLD;
    try {
      if (standardLabel) {
        const priceEl = standardLabel.querySelector('.shipping-option-price');
        if (priceEl) priceEl.textContent = isFree ? 'FREE' : '€13.00';
      }
      if (sameDayOption) {
        const priceEl = sameDayOption.querySelector('.shipping-option-price');
        if (priceEl) priceEl.textContent = isFree ? 'FREE' : '€14.99';
      }
      if (pickupLabel) {
        const priceEl = pickupLabel.querySelector('.shipping-option-price');
        if (priceEl) priceEl.textContent = 'FREE';
      }
    } catch (e) {
      console.warn('Failed to update shipping option prices:', e);
    }
  }
  
  /**
   * Setup shipping method listeners
   */
  function setupShippingMethods() {
    // Listen for shipping method changes
    const shippingRadios = document.querySelectorAll('input[name="shippingMethod"]');
    shippingRadios.forEach(radio => {
      radio.addEventListener('change', function() {
        shippingMethod = this.value;
        calculateTotals();
        renderOrderSummary();
      });
    });
    
    // Listen for address changes to check Dublin eligibility
    const cityInput = document.getElementById('city');
    const postalInput = document.getElementById('postalCode');
    
    // 🔧 FIX: Adicionar múltiplos event listeners (mobile compatibility)
    const events = ['input', 'blur', 'change'];
    
    if (cityInput) {
      events.forEach(event => {
        cityInput.addEventListener(event, updateShippingOptions);
      });
    }
    
    if (postalInput) {
      events.forEach(event => {
        postalInput.addEventListener(event, updateShippingOptions);
      });
    }
    
    // Initial check
    updateShippingOptions();
  }

  // ============================================
  // DISCOUNT CODE
  // ============================================
  
  
  function setupDiscountCode() {
    const discountInput = document.getElementById('discountCode');
    const applyButton = document.getElementById('applyDiscountBtn');
    
    if (!discountInput || !applyButton) return;
    
    applyButton.addEventListener('click', function() {
      if (submitting) return;
      // Once a coupon is applied the same button acts as "Remove"
      if (window.appliedCoupon) {
        removeDiscountCode();
        return;
      }
      applyDiscountCode(discountInput.value.trim().toUpperCase());
    });
    
    // Also apply on Enter key
    discountInput.addEventListener('keypress', function(e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        applyDiscountCode(discountInput.value.trim().toUpperCase());
      }
    });
  }
  
  /**
   * Auto-apply the code typed in #discountCode once the email is valid. It only calls
   * applyDiscountCode with the typed code; the server (/api/validate-coupon) still decides
   * the price. Silent when the email is not valid yet or there is no code. A rejected
   * code/email pair is not retried until one of them changes (the Apply button still works).
   */
  function autoApplyCouponOnEmail() {
    try {
      const discountInput = document.getElementById('discountCode');
      const applyBtn = document.getElementById('applyDiscountBtn');
      const emailInput = document.querySelector('#email');
      if (!discountInput || !applyBtn || !emailInput) return;
      const tryApply = function() {
        const code = discountInput.value.trim().toUpperCase();
        if (!code) return;
        if (submitting || window.appliedCoupon || couponValidating || discountInput.disabled || applyBtn.disabled) return;
        if (!emailInput.value.trim() || !emailInput.checkValidity()) return;
        const key = code + '|' + emailInput.value.trim();
        if (key === lastCouponTried) return;
        applyDiscountCode(code);
      };
      emailInput.addEventListener('change', tryApply);
      emailInput.addEventListener('blur', tryApply);
      // change fires when the field loses focus or Enter is pressed, not on every key
      discountInput.addEventListener('input', function() { lastCouponTried = ''; });
      discountInput.addEventListener('change', tryApply);
      tryApply();
    } catch (error) {
      console.error('Error auto-applying coupon:', error);
    }
  }

  function calculateSubtotal() {
    return cart.reduce((sum, item) => sum + ((item.price || 0) * (item.quantity || 0)), 0);
  }

  // ── Abandoned cart capture ──
  function saveAbandonedCart() {
    try {
      const emailInput = document.querySelector('#email');
      if (!emailInput || !emailInput.value.trim()) return;
      const email = emailInput.value.trim();
      const cart = JSON.parse(localStorage.getItem('electricink_cart') || '[]');
      if (!cart.length) return;
      const total = parseFloat(cart.reduce((s, i) => s + i.price * i.quantity, 0).toFixed(2));
      fetch('/api/abandoned-cart-save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, items: cart, total })
      }).catch(() => {});
    } catch {}
  }

  function attachAbandonedCartTrigger() {
    const emailInput = document.querySelector('#email');
    if (!emailInput) return;
    emailInput.addEventListener('blur', saveAbandonedCart);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', attachAbandonedCartTrigger);
  } else {
    attachAbandonedCartTrigger();
  }

  // (restore handled via restoreFromToken called from init)

  async function applyDiscountCode(codeArg) {
    const discountInput = document.getElementById('discountCode');
    const discountMessage = document.getElementById('discountMessage');
    const applyBtn = document.getElementById('applyDiscountBtn');
    const originalBtnText = applyBtn ? applyBtn.textContent : '';

    const code = (codeArg && String(codeArg).trim()) || (discountInput && discountInput.value.trim());

    if (!code) {
      showDiscountMessage('Enter a discount code', 'error');
      return;
    }

  

    const email = document.getElementById('email') ? document.getElementById('email').value : '';
    if (!email) {
      showDiscountMessage('Please enter your email first', 'error');
      return;
    }

    // One validation at a time (Enter, click and auto-apply can overlap)
    if (submitting || couponValidating) return;
    couponValidating = true;
    lastCouponTried = code + '|' + email.trim();
    let releaseValidation;
    couponValidationDone = new Promise(function(resolve) { releaseValidation = resolve; });

    // Get current subtotal
    const currentSubtotal = calculateSubtotal();

    // Show loading state
    if (applyBtn) {
      applyBtn.disabled = true;
      applyBtn.textContent = 'Validating...';
    }

    // AbortSignal.timeout is missing on Safari < 16, so use AbortController + setTimeout
    let couponTimer;
    try {
      const couponAbort = new AbortController();
      couponTimer = setTimeout(function() { couponAbort.abort(); }, 8000);
      const response = await fetch('/api/validate-coupon', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: code, email: email, subtotal: currentSubtotal }),
        signal: couponAbort.signal
      });

      const result = await response.json();

      if (result && result.valid) {
        window.appliedCoupon = result.coupon || { code };
        window.appliedDiscount = Number(result.discount || 0);

        showDiscountMessage(result.message || 'Coupon applied', 'success');
        calculateTotals();
        renderOrderSummary();

        // Lock the input and turn the button into "Remove"
        if (discountInput) discountInput.disabled = true;
        if (applyBtn) {
          applyBtn.disabled = false;
          applyBtn.textContent = 'Remove';
        }

        debugLog('[COUPON] Applied:', result.coupon && result.coupon.code, '- Discount:', result.discount);
      } else {
        showDiscountMessage(response.status === 429
          ? 'Too many attempts. Please try again in a minute.'
          : ((result && result.message) || 'Invalid coupon'), 'error');
        window.appliedCoupon = null;
        window.appliedDiscount = 0;
        if (applyBtn) {
          applyBtn.disabled = false;
          applyBtn.textContent = originalBtnText;
        }
      }
    } catch (error) {
      console.error('[COUPON] Validation error:', error);
      showDiscountMessage('Error validating coupon. Please try again.', 'error');
      if (applyBtn) {
        applyBtn.disabled = false;
        applyBtn.textContent = originalBtnText;
      }
      window.appliedCoupon = null;
      window.appliedDiscount = 0;
    } finally {
      clearTimeout(couponTimer);
      couponValidating = false;
      releaseValidation();
    }
  }
  
  function removeDiscountCode() {
    window.appliedCoupon = null;
    window.appliedDiscount = 0;

    const discountInput = document.getElementById('discountCode');
    const applyBtn = document.getElementById('applyDiscountBtn');
    if (discountInput) {
      discountInput.disabled = false;
      discountInput.value = '';
    }
    if (applyBtn) {
      applyBtn.disabled = false;
      applyBtn.textContent = 'Apply';
    }
    showDiscountMessage('', '');

    calculateTotals();
    renderOrderSummary();
  }

  function showDiscountMessage(message, type) {
    const discountMessage = document.getElementById('discountMessage');
    if (!discountMessage) return;
    
    discountMessage.textContent = message;
    discountMessage.className = `discount-message ${type}`;
  }

  // ============================================
  // STRIPE ELEMENTS
  // ============================================
  
  function initializeStripeElements() {
    // Create Stripe Elements instance
    const stripeElements = stripe.elements();

    // Custom styling for card element
    const style = {
      base: {
        color: '#000',
        fontFamily: '"Montserrat", sans-serif',
        fontSmoothing: 'antialiased',
        // 16px on phones so iOS doesn't zoom on focus (matches the ≤640px form inputs)
        fontSize: window.matchMedia('(max-width: 640px)').matches ? '16px' : '15px',
        '::placeholder': {
          color: '#999'
        }
      },
      invalid: {
        color: '#FF4444',
        iconColor: '#FF4444'
      }
    };

    // Create card element
    cardElement = stripeElements.create('card', { 
      style,
      hidePostalCode: true // Usamos o postal code do formulário
    });

    // Mount card element
    if (elements.cardElement) {
      cardElement.mount(elements.cardElement);
    }

    // Handle real-time validation errors
    cardElement.on('change', function(event) {
      if (event.error) {
        showCardError(event.error.message);
      } else {
        showCardError('');
      }
    });
  }

  // ============================================
  // FORM HANDLING
  // ============================================
  
  function setupFormHandler() {
    if (!elements.form) return;

    elements.form.addEventListener('submit', async function(e) {
      e.preventDefault();
      
      // Validate form
      if (!validateForm()) {
        return;
      }

      // Disable submit button
      setLoading(true);

      try {
        // Total on screen when the customer clicked, in cents (read before anything recalculates it)
        const shownTotalCents = Math.round(totals.total * 100);

        // A coupon still being validated would change the total after the click: wait for it,
        // then stop if the screen changed so the customer pays the total they see
        if (couponValidating) {
          const typedCoupon = (document.getElementById('discountCode') || { value: '' }).value.trim();
          await couponValidationDone;
          if (Math.round(totals.total * 100) !== shownTotalCents) {
            const updMsg = 'Your order total has been updated. Please check the summary and place your order again.';
            if (window.toast) {
              window.toast.error(updMsg, 8000);
            } else {
              showError(updMsg);
            }
            setLoading(false);
            return;
          }
          // Validation ended without applying the typed code: the error is already shown in the field
          if (typedCoupon && !window.appliedCoupon) {
            setLoading(false);
            return;
          }
        }

        // 🔧 FIX: Force update shipping options before payment (safety check)
        debugLog('🔒 Final check before payment...');
        updateShippingOptions();
        
        // Create payment intent
        const requestedMethod = shippingMethod;
        const clientSecret = await createPaymentIntent();

        if (!clientSecret) {
          throw new Error('Failed to create payment intent');
        }

        // Same-day refused by the server: stop before charging the card
        if (sameDayWasDowngraded(requestedMethod)) {
          setLoading(false);
          return;
        }

        // Server total differs from what the customer saw: stop before charging the card
        if (serverTotalChanged(shownTotalCents)) {
          setLoading(false);
          return;
        }

        // Confirm payment with Stripe (with 3D Secure / SCA support)
        const billingDetails = {
          name: `${elements.form.firstName.value} ${elements.form.lastName.value}`,
          email: elements.form.email.value,
          phone: elements.form.phone.value,
          address: {
            line1: elements.form.address.value,
            line2: elements.form.address2.value || null,
            city: elements.form.city.value,
            postal_code: elements.form.postalCode.value,
            country: elements.form.country.value
          }
        };

        const { error, paymentIntent } = await stripe.confirmCardPayment(clientSecret, {
          payment_method: {
            card: cardElement,
            billing_details: billingDetails
          }
        });

        if (error) {
          // Payment failed (card declined, network error, etc.)
          console.error('Payment error:', error);
          if (window.toast) {
            window.toast.error(error.message, 5000);
          }
          showError(error.message);
          setLoading(false);
          return;
        }

        // Handle payment intent status (including 3D Secure)
        await handlePaymentIntentStatus(paymentIntent, clientSecret, billingDetails);

      } catch (error) {
        console.error('Checkout error:', error);
        const checkoutErrorMessage = (error && error.userMessage) || 'Payment processing failed. Please try again.';
        if (window.toast) {
          window.toast.error(checkoutErrorMessage, 8000);
        }
        showError(checkoutErrorMessage);
        setLoading(false);
      }
    });
  }

  // ============================================
  // PREFILL USER EMAIL
  // ============================================
  // Após renderizar o form, pré-preencher email se o usuário estiver logado
  async function prefillUserEmail(userArg) {
    try {
      // Auth removed - guest checkout only
      let user = userArg || null;
      if (!user) {
        // (previously attempted to fetch current user; intentionally guest-only)
      }

      const emailInput = document.querySelector('#email') || (elements.form && elements.form.email);
      if (!emailInput) return;

      if (user && user.email) {
        emailInput.value = user.email;
        emailInput.readOnly = true; // readOnly para enviar no form
        emailInput.style.backgroundColor = '#f3f4f6';
        emailInput.style.cursor = 'not-allowed';

        // Evitar duplicar a nota
        const parent = emailInput.parentElement || elements.form;
        if (parent) {
          const existingNote = parent.querySelector('.prefill-email-note');
          if (!existingNote) {
            const note = document.createElement('small');
            note.className = 'prefill-email-note';
            note.style.color = '#6b7280';
            note.style.fontSize = '12px';
            note.textContent = 'Account email';
            parent.appendChild(note);
          }
        }
      } else {
        // User signed out / guest: ensure field is editable and note removed
        emailInput.readOnly = false;
        emailInput.style.backgroundColor = '';
        emailInput.style.cursor = '';
        const parent = emailInput.parentElement || elements.form;
        if (parent) {
          const existingNote = parent.querySelector('.prefill-email-note');
          if (existingNote) existingNote.remove();
        }
      }
    } catch (e) {
      // Convidado: manter campo editável
      console.warn('prefillUserEmail error:', e);
    }
  }

  // ============================================
  // VALIDATION
  // ============================================
  
  function validateForm() {
    const form = elements.form;
    
    // Check if form is valid (HTML5 validation)
    if (!form.checkValidity()) {
      form.reportValidity();
      return false;
    }

    // Additional custom validation
    const email = form.email.value;
    if (!isValidEmail(email)) {
      if (window.toast) {
        window.toast.error('Invalid email');
      }
      showError('Invalid email');
      form.email.focus();
      return false;
    }

    return true;
  }

  function isValidEmail(email) {
    const re = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return re.test(email);
  }

  // ============================================
  // PAYMENT PROCESSING
  // ============================================
  
  /**
   * Handle Payment Intent Status with 3D Secure / SCA Support
   * Following Stripe best practices for PSD2 compliance
   * @param {Object} paymentIntent - Stripe Payment Intent object
   * @param {String} clientSecret - Payment Intent client secret
   * @param {Object} billingDetails - Customer billing details
   */
  async function handlePaymentIntentStatus(paymentIntent, clientSecret, billingDetails) {
    try {
      switch (paymentIntent.status) {
        case 'succeeded':
          // Payment succeeded immediately (no 3DS required)
          debugLog('Payment succeeded without additional authentication');
          handlePaymentSuccess(paymentIntent);
          break;

        case 'requires_action':
        case 'requires_source_action':
          // 3D Secure authentication required
          debugLog('3D Secure authentication required');
          
          // Show user-friendly message
          if (window.toast) {
            window.toast.info('Please complete authentication with your bank', 3000);
          }
          
          // Stripe will automatically show 3DS modal
          const { error: actionError, paymentIntent: confirmedIntent } = await stripe.handleCardAction(clientSecret);
          
          if (actionError) {
            // 3DS authentication failed
            console.error('3D Secure authentication failed:', actionError);
            if (window.toast) {
              window.toast.error(actionError.message, 5000);
            }
            showError(actionError.message);
            setLoading(false);
            return;
          }
          
          // After 3DS, check final status
          if (confirmedIntent.status === 'succeeded') {
            debugLog('Payment succeeded after 3D Secure authentication');
            handlePaymentSuccess(confirmedIntent);
          } else if (confirmedIntent.status === 'requires_payment_method') {
            // 3DS completed but payment still failed (card declined after auth)
            console.error('Payment failed after 3D Secure authentication');
            if (window.toast) {
              window.toast.error('Card declined. Try another.', 5000);
            }
            showError('Card declined. Try another.');
            setLoading(false);
          } else {
            // Unexpected status after 3DS
            console.error('Unexpected payment status after 3DS:', confirmedIntent.status);
            if (window.toast) {
              window.toast.error('Payment processing error. Please try again.', 5000);
            }
            showError('Payment processing error. Please try again.');
            setLoading(false);
          }
          break;

        case 'requires_payment_method':
          // Payment failed, customer needs to try different payment method
          console.error('Payment requires different payment method');
          if (window.toast) {
            window.toast.error('Card declined. Try another.', 5000);
          }
          showError('Card declined. Try another.');
          setLoading(false);
          break;

        case 'processing':
          // Payment is processing (async payment methods like SEPA, bank transfers)
          debugLog('Payment is processing asynchronously');
          if (window.toast) {
            window.toast.info('Payment is processing. You will receive confirmation via email.', 5000);
          }
          // For async payments, still consider it success and redirect
          handlePaymentSuccess(paymentIntent);
          break;

        case 'canceled':
          // Payment was canceled
          console.error('Payment was canceled');
          if (window.toast) {
            window.toast.error('Payment canceled.', 5000);
          }
          showError('Payment canceled.');
          setLoading(false);
          break;

        default:
          // Unknown status
          console.error('Unknown payment intent status:', paymentIntent.status);
          if (window.toast) {
            window.toast.error('Payment status unclear. Please contact support.', 5000);
          }
          showError('Payment status unclear. Please contact support.');
          setLoading(false);
      }
    } catch (error) {
      console.error('Error handling payment intent status:', error);
      if (window.toast) {
        window.toast.error('Payment processing error. Please try again.', 5000);
      }
      showError('Payment processing error. Please try again.');
      setLoading(false);
    }
  }
  
  async function createPaymentIntent(shippingOverride) {
    try {
      // Prepare cart items for backend validation
      // 🔧 FIX: Normalize product IDs (underscore → hífen)
      const cartItems = cart.map(item => ({
        id: item.id.replace(/_/g, '-'),  // transfer_it → transfer-it
        quantity: item.quantity,
        stripe_price_id: item.stripe_price_id,
        ...(item.variant && { variant: item.variant })
      }));
      
      debugLog('🔍 Normalized cart items:', cartItems);

      // Prepare shipping address (COMPLETE)
      let shippingAddress = {
        method: shippingMethod,
        line1: elements.form.address?.value || elements.form.street?.value || '',
        line2: elements.form.address2?.value || elements.form.complement?.value || '',
        city: elements.form.city?.value || '',
        state: elements.form.state?.value || '',
        postalCode: elements.form.postalCode?.value || '',
        country: elements.form.country?.value || '',
        phone: elements.form.phone?.value || '',
        firstName: elements.form.firstName?.value || '',
        lastName: elements.form.lastName?.value || ''
      };

      // If a shipping override is provided (e.g. from Payment Request / Apple Pay), merge it
      if (shippingOverride && typeof shippingOverride === 'object') {
        shippingAddress = { ...shippingAddress, ...shippingOverride };
      }

      // Send to backend for SECURE price calculation
      // Auth removed - guest checkout only
      // Attach authUid when available so backend can associate orders to UID
      // Auth is optional — callers should continue as guest when no user available
      let currentUser = null;
      const orderData = {
        cartItems: cartItems,
        shippingAddress: shippingAddress,
        authUid: (currentUser && currentUser.uid) ? currentUser.uid : null,
        metadata: {
          customer_email: elements.form.email.value,
          customer_name: `${elements.form.firstName.value} ${elements.form.lastName.value}`,
          items_count: cart.length
        }
      };
      // Attach coupon info if present (frontend sends validated coupon data)
      if (window.appliedCoupon) {
        orderData.couponCode = window.appliedCoupon.code || null;
        orderData.discount = Number(window.appliedDiscount || 0);
      } else {
        orderData.couponCode = null;
        orderData.discount = 0;
      }

      debugLog('📤 [CHECKOUT] Sending orderData:', {
        hasUser: !!orderData.authUid,
        authUid: orderData.authUid,
        email: orderData.metadata.customer_email
      });

      debugLog('🔒 Sending cart to backend for price validation...');

      // Call API function
      // Auth removed - guest checkout only
      // Include server-trusted ID token when available so backend can stamp user UID
      let authHeader = {};

      const response = await fetch(PAYMENT_INTENT_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeader
        },
        body: JSON.stringify(orderData)
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        const err = new Error(errorData.error || `HTTP error! status: ${response.status}`);
        // 400/429 messages from the server are written for customers; other statuses stay generic
        if ((response.status === 400 || response.status === 429) && errorData.error) {
          err.userMessage = errorData.error;
        }
        throw err;
      }

      const data = await response.json();

      if (!data.clientSecret) {
        throw new Error('Invalid response from payment server');
      }

      lastChargedShippingMethod = (data.calculatedTotals && data.calculatedTotals.shippingMethodCharged) || null;

      // Verify backend calculations match frontend and always prefer backend
      if (data.calculatedTotals) {
        debugLog('✅ Backend price validation:', data.calculatedTotals);

        // Update frontend totals with backend values (backend is source of truth)
        totals.subtotal = data.calculatedTotals.subtotal != null ? Number(data.calculatedTotals.subtotal) : totals.subtotal;
        totals.shipping = data.calculatedTotals.shipping != null ? Number(data.calculatedTotals.shipping) : totals.shipping;
        totals.vat = data.calculatedTotals.vat != null ? Number(data.calculatedTotals.vat) : totals.vat;
        totals.total = data.calculatedTotals.total != null ? Number(data.calculatedTotals.total) : totals.total;
        totals.discountPercent = Number(data.calculatedTotals.discountPercent || 0);
        totals.discount = Number(data.calculatedTotals.discount || 0);
        totals.campaignExtra = Number(data.calculatedTotals.campaignExtra || 0);
        // Re-render summary with authoritative values
        renderOrderSummary();
      }

      return data.clientSecret;

    } catch (error) {
      console.error('❌ Payment intent creation error:', error);
      throw error;
    }
  }

  function handlePaymentSuccess(paymentIntent) {
    // Save order info to localStorage (completo para success page)
    const orderInfo = {
      paymentIntentId: paymentIntent.id,
      amount: totals.total,
      currency: 'eur',
      email: elements.form.email.value,
      name: `${elements.form.firstName.value} ${elements.form.lastName.value}`,
      date: new Date().toISOString(),
      items: cart,
      totals: {
        subtotal: totals.subtotal,
        shipping: totals.shipping,
        shippingText: totals.shipping === 0 ? 'FREE' : `€${totals.shipping.toFixed(2)}`,
        vat: totals.vat,
        total: totals.total,
        campaignExtra: Number.isFinite(totals.campaignExtra) && totals.campaignExtra >= 0 ? totals.campaignExtra : 0
      },
      shipping: {
        firstName: elements.form.firstName.value,
        lastName: elements.form.lastName.value,
        address: elements.form.address.value,
        address2: elements.form.address2?.value || '',
        city: elements.form.city.value,
        postalCode: elements.form.postalCode.value,
        country: elements.form.country.value,
        phone: elements.form.phone.value
      }
    };

    try {
      localStorage.setItem('electricink_last_order', JSON.stringify(orderInfo));
    } catch (error) {
      console.error('Error saving order info:', error);
    }

    // Clear cart
    try {
      localStorage.removeItem('electricink_cart');
      localStorage.removeItem('electricink_saved_coupon');
      if (window.cart && typeof window.cart.updateCartCount === 'function') {
        window.cart.updateCartCount();
      }
    } catch (error) {
      console.error('Error clearing cart:', error);
    }

    // META PIXEL: Purchase — antes do redirect (dedup com server event via transaction_id)
    if (typeof fbq === 'function') {
      fbq('track', 'Purchase', {
        value: totals.total,
        currency: 'EUR',
        transaction_id: paymentIntent.id
      });
    }

    // Redirect to success page — delay garante que fbq dispara antes de sair
    setTimeout(() => {
      window.location.href = `/success.html?payment_intent=${paymentIntent.id}`;
    }, 100);
  }

  // ============================================
  // UI HELPERS
  // ============================================
  
  function setLoading(isLoading) {
    submitting = isLoading;
    if (!elements.submitBtn) return;

    elements.submitBtn.disabled = isLoading;

    if (elements.buttonText) {
      elements.buttonText.style.display = isLoading ? 'none' : 'inline';
    }

    if (elements.spinner) {
      elements.spinner.style.display = isLoading ? 'inline-block' : 'none';
    }
  }

  function showError(message) {
    // Callers already raise a toast; this is only the fallback for when the toast
    // module failed to load — shown inline instead of a blocking alert().
    if (!message || window.toast) return;
    showCardError(message);
  }

  function showCardError(message) {
    if (!elements.cardErrors) return;
    elements.cardErrors.textContent = message;
  }

  // ============================================
  // START
  // ============================================
  
  // Initialize when DOM is ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // Re-run prefill when page is shown (including when restored from bfcache via back/forward)
  window.addEventListener('pageshow', async (event) => {
    debugLog('[CHECKOUT] Page shown, re-checking auth...', { persisted: !!event.persisted });
    try {
      // Auth removed - guest checkout only
      // const currentUser = await getCurrentUser();
      // if (currentUser) {
      //   await prefillUserEmail(currentUser);
      // } else {
        // Ensure field is unlocked for guests
        await prefillUserEmail(null);
      // }
    } catch (e) {
      debugLog('[CHECKOUT] pageshow prefill error:', e && e.message ? e.message : e);
    }
  });

})();
