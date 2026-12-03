# CLAUDE.md — electricink-ie

## O que é este projecto
Site público da Electric Ink IE: loja online, checkout com Stripe
(só como convidado) e integração com o sistema interno
(electricink-internal no Railway). O loyalty (Black Cat Rewards) e a
conta de cliente estão desativados: account.html só abre com ?reset=
(senão redireciona para /), loyalty.html redireciona sempre para /, e o
código continua no repo à espera de remoção.

## Regras de trabalho
- Ler o ficheiro completo antes de o alterar; descrever o problema com evidência antes do fix
- Uma mudança cirúrgica por pedido; sem rewrites de arquitetura
- Não inventar nomes de funções, variáveis ou endpoints
- Sem git add, commit nem push; nunca abrir .env* nem imprimir segredos

## Stack
- Vercel (frontend estático + serverless API routes)
- Frontend: Vanilla JS. Os ficheiros com import/export são ES modules (ex. js/checkout.js importa de ./constants.js); muitos outros em js/ são scripts clássicos sem import/export (ex. account.js, cart-drawer.js, desktop-header.js, mobile-header.js, category-page.js, homepage-prices.js)
- API routes: CommonJS (require/module.exports) — NÃO misturar
- Stripe: PaymentIntent + webhooks + Payment Request Button
- Firebase/Firestore: NÃO é usado por nenhuma rota em api/*.js (nem para
  orders — a idempotência das orders é garantida pelo internal via
  ON CONFLICT (order_id)). Resta apenas resíduo: check de env
  FIREBASE_SERVICE_ACCOUNT em api/create-payment-intent.js e
  scripts/dev-server.js, que faz require de api/lib/firebase-admin
  (ficheiro que já não existe)
- Rate limiting: os 4 pontos (api/catalog.js, api/validate-coupon.js,
  api/convention-apply.js, api/create-payment-intent.js) usam new Map()
  em memória, por instância serverless — ineficaz entre cold starts,
  conhecido e documentado como tal
- Abandoned carts: vivem na PostgreSQL do electricink-internal (tabela
  abandoned_carts, restore_token + expiração), consumidos via
  api/abandoned-cart-save.js e api/abandoned-cart-convert.js neste repo
- Resend: o SDK usa-se diretamente em api/webhooks-stripe.js e api/ship-notify.js (api/lib/resend.js existe mas não é importado e está excluído do deploy). O SDK devolve { data, error } sem lançar exceção quando a API recusa o envio, e este código ainda não lê `error` (ver Divergências conhecidas)
- Logger: api/lib/** é excluído do deploy pelo .vercelignore (limite de
  funções serverless do plano Vercel) — cada rota em api/*.js define o
  seu próprio logger inline (padrão: const logger = { info: console.log,
  ... }). NUNCA fazer require('./lib/...') de dentro de api/ — causa
  MODULE_NOT_FOUND em produção (500 no catálogo e no PaymentIntent, set 2026).
  Qualquer código partilhado entre funções serverless deve viver em /lib
  na raiz do repositório, fora de /api.
  Exceções conhecidas: api/catalog.js e api/config.js usam console.error
  diretamente. O Sentry está em stub (captureException só faz
  console.error) em api/create-payment-intent.js e api/webhooks-stripe.js.
  api/lib/sentry.js e api/lib/logger.js existem mas ninguém os importa.

## Ficheiros críticos
- api/webhooks-stripe.js — a idempotência é do internal (ON CONFLICT (order_id); resposta duplicate: true). Este ficheiro não usa Firestore
- api/create-payment-intent.js — preços server-side + buildItemsMeta
- api/validate-coupon.js — validação de cupons Stripe
- api/catalog.js — proxy para o internal que remove o custo do fornecedor e acrescenta promo_active e effective_price_ex (usa ../lib/promo)
- api/lib/constants.js — NÃO USADO (código morto): não é importado por
  nenhum ficheiro, é excluído do deploy pelo .vercelignore, e não contém
  catálogo (só SHIPPING_METHODS, FREE_SHIPPING_THRESHOLD, PRODUCT_FIELDS).
  Não confundir com js/constants.js, que é o usado pelo frontend
- js/checkout.js — fluxo completo + Express Checkout
- js/account.js — auth, loyalty, dashboard (INATIVO: account.html redireciona para /; remoção planeada)
- js/cart-drawer.js — sem import/export; as páginas com carrinho carregam-no com ou sem type="module" (não é obrigatório)
- js/homepage-prices.js — preços dinâmicos via /api/catalog
- vercel.json — functions (maxDuration 30), headers (CSP) e cleanUrls; não tem rewrites
- js/product-page.js — página de produto (catálogo, reviews, waitlist)
- js/category-page.js — listagem via /api/catalog?type=products
- js/success.js — chama /api/abandoned-cart-convert
- js/constants.js — INTERNAL_API_URL e FREE_SHIPPING_THRESHOLD (usado pelo frontend)
- api/ship-notify.js — email de envio (Resend); não há chamadas conhecidas a partir do internal

## Padrões obrigatórios

### Preços
- Preços: o internal devolve preços ex-IVA e o site calcula o gross (× 1.23) em api/create-payment-intent.js; o fallback local data/*.json traz o gross. IVA fixo de 23%
- price_ex para o internal: gross / 1.23
- NUNCA enviar gross como price_ex
- buildItemsMeta(): guard de 490 chars para metadata Stripe

### Webhook
- Idempotente via internal: se /api/sales/website responder duplicate: true, os emails não são enviados
- Só devolve 200 ao Stripe depois de processar tudo (POST ao internal com timeout de 25 s e os dois emails; maxDuration 30 s). Um erro no POST ao internal ou num email NÃO faz o Stripe reenviar, porque é apanhado dentro do handler e o 200 sai na mesma. O handler devolve 400 se a assinatura ou os metadados forem inválidos e 500 para outros erros não tratados (api/webhooks-stripe.js, por volta das linhas 276, 291 e 343)
- Logger sempre — nunca console.log nas API routes
- POST para internal /api/sales/website é best-effort

### Express Checkout
- ev.complete('success') ANTES de qualquer redirect
- stripe.confirmCardPayment com handleActions: false

### Frontend
- Nunca hardcode de chaves secretas (a chave publishable do Stripe, pk_live_, está em checkout.html e é pública por natureza)

## Fluxos críticos — testar após mudar
1. Carrinho → checkout → pagamento Stripe
2. Google Pay / Apple Pay → ev.complete → success page
3. Cupão aplicado correctamente no total, e igual ao catálogo
4. Webhook idempotente (segunda chamada não duplica)
5. Limiar de portes grátis visível no carrinho

## Endpoints do internal que o site consome
- POST /api/sales/website — x-webhook-secret
- GET /api/loyalty/rank-discount — NÃO é consumido (chamada comentada em api/create-payment-intent.js)
- GET /api/reviews — público
- POST /api/reviews — público
- GET /api/products/:id — x-crm-secret (via api/catalog.js)
- POST /api/abandoned-cart-save — bridge local, anexa x-webhook-secret
  server-side antes de reencaminhar para o internal
- POST /api/abandoned-cart-convert — idem
- GET /api/abandoned-cart/restore — directo ao internal, autenticado por
  token na própria URL, não por header
- GET /api/products — x-crm-secret (api/create-payment-intent.js, preços server-side; também api/catalog.js)
- GET /api/sales/website/has-orders?email= — x-webhook-secret (cupões first_order_only, em api/create-payment-intent.js e api/validate-coupon.js)
- PATCH /api/sales/refund/:pi — x-webhook-secret (api/webhooks-stripe.js)
- GET /api/sales/:id — x-crm-secret (api/ship-notify.js)
- POST /api/conventions — x-webhook-secret (api/convention-apply.js)
- POST /api/waitlist/notify-me — público (js/product-page.js)
- /api/auth/* e /api/loyalty/* (badges, rewards, redeem, redemptions, my-orders, notifications) — js/account.js e os headers, INATIVOS; js/checkout.js também chama /api/auth/me quando existe ei_loyalty_token em localStorage

## Divergências conhecidas (por corrigir, não são regras)
- Webhook: o SDK do Resend 3.5.0 devolve { data, error } e o código lê result.id em vez de data.id; um email recusado fica no log como enviado e o emailId sai undefined. Sem retry se o POST ao internal falhar (só fica um log)
- Express Checkout: no ramo requires_action, stripe.handleCardAction corre antes de ev.complete (js/checkout.js, por volta das linhas 699 e 704), ao contrário do comentário e da regra acima. A verificar na documentação do Stripe
- Código morto: api/lib/constants.js, logger.js, resend.js e sentry.js; scripts/dev-server.js faz require de api/lib/firebase-admin, que não existe; check residual de FIREBASE_SERVICE_ACCOUNT em api/create-payment-intent.js
- js/cart-drawer.js tem o limiar de portes grátis (150) escrito à mão em vez de FREE_SHIPPING_THRESHOLD
- js/checkout.js: comentário obsoleto sobre ?debug=true
- checkout: envia ei_loyalty_token como customerToken e o rank discount está comentado em api/create-payment-intent.js

## Contexto partilhado (HQ)
- O contexto de negócio comum aos repos vive fora deste repo, em `/Users/appreciart/Developer/electric-ink-hq`
- Antes de decisões de negócio (prioridades, preços, promoções, copy, ofertas), ler `/Users/appreciart/Developer/electric-ink-hq/contexto/README.md`
- Handoffs entre sessões e repos: `/Users/appreciart/Developer/electric-ink-hq/contexto/handoffs/`
- As regras técnicas deste ficheiro continuam a mandar neste repo; o HQ não as substitui
- Em conflito entre o HQ e o código, manda o código: reporta a divergência em vez de a corrigir sozinho
- Não copiar conteúdo do HQ para este ficheiro
