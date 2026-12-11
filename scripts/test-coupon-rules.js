#!/usr/bin/env node
// Per-code coupon rules (CATBACK10, MISSEDYOU15, BLACKCAT10) through the real resolveCoupon
// in lib/coupon.js, with simulated Stripe, internal (fetch) and Date.now. No network, no keys.
// Run: node scripts/test-coupon-rules.js
'use strict';
const assert = require('assert');
const path = require('path');
const { resolveCoupon } = require(path.join(__dirname, '..', 'lib', 'coupon'));

process.env.INTERNAL_API_URL = 'http://internal.test';
const NOW = Date.parse('2026-12-15T12:00:00Z');
Date.now = () => NOW;
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days, extraMs = 0) => new Date(NOW - days * DAY + extraMs).toISOString();

// Simulated promotion codes. BLACKCAT10 is assumed to be first order only in Stripe.
const promo = (code, percent, metadata = {}) => ({
  id: 'promo_' + code, code, active: true, customer: null, metadata: {}, restrictions: {},
  coupon: { id: 'coupon_' + code, valid: true, percent_off: percent, amount_off: null, metadata }
});
const PROMOS = {
  CATBACK10: promo('CATBACK10', 10),
  MISSEDYOU15: promo('MISSEDYOU15', 15),
  BLACKCAT10: promo('BLACKCAT10', 10, { first_order_only: 'true' })
};
const stripe = {
  promotionCodes: { list: async ({ code }) => ({ data: PROMOS[code] ? [PROMOS[code]] : [] }) }
};

// Simulated internal
let internal;
let urls = [];
global.fetch = async (url) => { urls.push(url); return internal(); };
const answer = (body) => async () => ({ ok: true, status: 200, json: async () => body });
const history = (websiteOrders, lastPurchaseAt, codeUsed = false) => answer({
  has_orders: websiteOrders > 0, website_orders: websiteOrders,
  last_purchase_at: lastPurchaseAt, code_used: codeUsed
});
const down = async () => { throw new TypeError('fetch failed'); };
const old = (hasOrders) => answer({ has_orders: hasOrders });

const WHY = {
  email_required: 'falta o email',
  not_first_order: 'cupom só para a primeira compra e já existe encomenda no site',
  not_second_order: 'cupom só para a segunda encomenda (exige exatamente 1 no site)',
  not_lapsed: 'sem compra anterior há pelo menos 90 dias completos',
  code_used: 'este cliente já usou o código',
  technical: 'não foi possível confirmar o histórico no internal; preço normal'
};
const ACCEPT = {
  CATBACK10: 'tem exatamente 1 encomenda no site',
  MISSEDYOU15: 'última compra há 90 dias ou mais e código nunca usado',
  BLACKCAT10: 'sem encomendas no site'
};

// [description, code, email, internal answer, expected reason (null = accepted)]
const CASES = [
  ['0 encomendas no site', 'CATBACK10', 'zero@example.com', history(0, null), 'not_second_order'],
  ['1 encomenda no site', 'CATBACK10', 'one@example.com', history(1, daysAgo(10)), null],
  ['2 encomendas no site', 'CATBACK10', 'two@example.com', history(2, daysAgo(10)), 'not_second_order'],
  ['1 encomenda, código em minúsculas', 'catback10', 'lower@example.com', history(1, daysAgo(10)), null],
  ['sem compras', 'MISSEDYOU15', 'none@example.com', history(0, null), 'not_lapsed'],
  ['última compra há 89 dias', 'MISSEDYOU15', 'd89@example.com', history(1, daysAgo(89)), 'not_lapsed'],
  ['falta 1 segundo para os 90 dias', 'MISSEDYOU15', 'almost@example.com', history(1, daysAgo(90, 1000)), 'not_lapsed'],
  ['última compra há 90 dias', 'MISSEDYOU15', 'd90@example.com', history(1, daysAgo(90)), null],
  ['última compra há 500 dias (sem limite máximo)', 'MISSEDYOU15', 'd500@example.com', history(1, daysAgo(500)), null],
  ['90 dias, código já usado', 'MISSEDYOU15', 'used@example.com', history(1, daysAgo(90), true), 'code_used'],
  ['compra no POS há 7 dias, 0 no site', 'MISSEDYOU15', 'pos@example.com', history(0, daysAgo(7)), 'not_lapsed'],
  ['cliente novo', 'BLACKCAT10', 'new@example.com', history(0, null), null],
  ['com encomenda no site', 'BLACKCAT10', 'back@example.com', history(1, daysAgo(10)), 'not_first_order'],
  ['internal em baixo', 'CATBACK10', 'down@example.com', down, 'technical'],
  ['internal em baixo', 'MISSEDYOU15', 'down@example.com', down, 'technical'],
  ['internal em baixo', 'BLACKCAT10', 'down@example.com', down, 'technical'],
  ['internal antigo (só has_orders)', 'CATBACK10', 'old@example.com', old(true), 'technical'],
  ['internal antigo (só has_orders)', 'MISSEDYOU15', 'old@example.com', old(false), 'technical'],
  ['internal antigo, cliente novo (sem mudança)', 'BLACKCAT10', 'old@example.com', old(false), null],
  ['sem email', 'CATBACK10', '', history(1, daysAgo(10)), 'email_required'],
  ['sem email', 'MISSEDYOU15', '', history(1, daysAgo(120)), 'email_required'],
  ['sem email', 'BLACKCAT10', '', history(0, null), 'email_required']
];

(async () => {
  let passed = 0;
  for (const [description, code, email, reply, expected] of CASES) {
    internal = reply;
    urls = [];
    const result = await resolveCoupon({ stripe, code, email, subtotal: 100 });
    const name = `${code.padEnd(11)} | ${(email || '(vazio)').padEnd(18)} | ${description}`;
    const verdict = result.ok
      ? `aceita (-€${result.discount.toFixed(2)} em €100): ${ACCEPT[code.toUpperCase()]}`
      : `recusa: ${WHY[result.reason] || result.reason} ["${result.message}"]`;
    try {
      assert.strictEqual(result.ok ? null : result.reason, expected);
      // The code goes to the internal only for the codes whose rule needs it
      const base = 'http://internal.test/api/sales/website/has-orders?email=' + encodeURIComponent(email);
      const wanted = !email ? [] : [code.toUpperCase() === 'BLACKCAT10' ? base : `${base}&code=${code.toUpperCase()}`];
      assert.deepStrictEqual(urls, wanted);
      passed++;
      console.log(`PASS ${name}\n     ${verdict}`);
    } catch (err) {
      console.log(`FAIL ${name}\n     ${verdict}\n     ${err.message}`);
    }
  }
  console.log(`${passed}/${CASES.length} passed`);
  process.exit(passed === CASES.length ? 0 : 1);
})();
