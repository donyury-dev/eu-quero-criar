import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return new Response(JSON.stringify({ error: 'Método não permitido.' }), { status: 405, headers: { ...CORS, 'Content-Type': 'application/json' } });

  let reservation: { tenantId: string; id: string } | null = null;
  let providerRequestStarted = false;
  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  const mpToken = Deno.env.get('MP_ACCESS_TOKEN');

  try {
    if (!mpToken) throw new Error('Pagamento temporariamente indisponível.');
    const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
    const { data: userData, error: userError } = await admin.auth.getUser(token);
    if (userError || !userData.user?.email) throw new Error('Sessão inválida. Faça login novamente.');

    const { data: profile, error: profileError } = await admin.from('profiles').select('tenant_id, role, name').eq('user_id', userData.user.id).not('tenant_id', 'is', null).maybeSingle();
    if (profileError || !profile?.tenant_id || profile.role !== 'owner') throw new Error('Somente o responsável pelo estabelecimento pode contratar a assinatura.');
    const tenantId = profile.tenant_id;
    const { data: subscription, error: subscriptionError } = await admin.from('subscriptions').select('*').eq('tenant_id', tenantId).maybeSingle();
    if (subscriptionError || !subscription) throw new Error('Não foi possível localizar a assinatura do estabelecimento.');
    if (subscription.plan === 'permanente' && subscription.status === 'active') throw new Error('Este estabelecimento já possui uma licença permanente ativa.');
    const { data: refundRequest, error: refundError } = await admin.from('subscription_refund_requests').select('confirmed_at').eq('tenant_id', tenantId).maybeSingle();
    if (refundError) throw new Error('Não foi possível verificar a situação da assinatura.');
    if (refundRequest && !refundRequest.confirmed_at) throw new Error('O reembolso está em andamento. Aguarde a confirmação antes de contratar novamente.');
    if (subscription.cancellation_requested_at && !subscription.cancellation_confirmed_at) throw new Error('O cancelamento está em andamento. Aguarde a confirmação antes de contratar novamente.');
    if (subscription.cancellation_confirmed_at && subscription.current_period_end && new Date(subscription.current_period_end).getTime() > Date.now()) throw new Error('Seu acesso continua ativo até o fim do período pago. Aguarde o vencimento para contratar novamente.');

    if (subscription.provider_sub_id) {
      if (String(subscription.provider_sub_id).startsWith('creating:')) throw new Error('A assinatura está em verificação. Entre em contato com o suporte antes de tentar novamente.');
      const existingResponse = await fetch(`https://api.mercadopago.com/preapproval/${encodeURIComponent(subscription.provider_sub_id)}`, { headers: { Authorization: `Bearer ${mpToken}` } });
      if (!existingResponse.ok) throw new Error('Não foi possível consultar sua assinatura no Mercado Pago. Tente novamente.');
      const existing = await existingResponse.json();
      if (existing.external_reference !== `${tenantId}|subscription`) throw new Error('Não foi possível verificar a assinatura existente.');
      if (existing.status === 'pending' && existing.init_point) return new Response(JSON.stringify({ init_point: existing.init_point }), { headers: { ...CORS, 'Content-Type': 'application/json' } });
      if (existing.status !== 'cancelled' && existing.status !== 'canceled') throw new Error('Já existe uma assinatura. Gerencie seu pagamento no Mercado Pago.');
      const { data: cleared, error: clearError } = await admin.from('subscriptions').update({ provider_sub_id: null, updated_at: new Date().toISOString() }).eq('tenant_id', tenantId).eq('provider_sub_id', subscription.provider_sub_id).select('tenant_id').maybeSingle();
      if (clearError || !cleared) throw new Error('A assinatura foi alterada. Atualize a página e tente novamente.');
    }

    const reservationId = `creating:${crypto.randomUUID()}`;
    const { data: claimed, error: claimError } = await admin.from('subscriptions').update({ provider_sub_id: reservationId, updated_at: new Date().toISOString() }).eq('tenant_id', tenantId).is('provider_sub_id', null).select('tenant_id').maybeSingle();
    if (claimError || !claimed) throw new Error('A assinatura está sendo preparada. Aguarde e tente novamente.');
    reservation = { tenantId, id: reservationId };

    providerRequestStarted = true;
    const response = await fetch('https://api.mercadopago.com/preapproval', {
      method: 'POST',
      headers: { Authorization: `Bearer ${mpToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reason: profile.name?.trim() ? `Kalbix Agenda — ${profile.name.trim().replace(/\s+/g, ' ').slice(0, 45)}` : 'Kalbix Agenda — Mensalidade',
        external_reference: `${tenantId}|subscription`,
        payer_email: userData.user.email,
        auto_recurring: { frequency: 1, frequency_type: 'months', transaction_amount: 49.90, currency_id: 'BRL' },
        back_url: 'https://kalbix.vercel.app/#/admin?tab=subscription',
        notification_url: `${Deno.env.get('SUPABASE_URL')}/functions/v1/mp-webhook`,
        status: 'pending',
      }),
    });
    const result = await response.json();
    if (!response.ok || !result.id || !result.init_point) throw new Error('Não foi possível iniciar a assinatura no Mercado Pago. Tente novamente.');

    const { data: saved, error: saveError } = await admin.from('subscriptions').update({ provider_sub_id: result.id, provider: 'mercopago', plan: 'monthly', price_cents: 4990, cancellation_requested_at: null, cancellation_confirmed_at: null, updated_at: new Date().toISOString() }).eq('tenant_id', tenantId).eq('provider_sub_id', reservationId).select('tenant_id').maybeSingle();
    if (saveError || !saved) {
      await fetch(`https://api.mercadopago.com/preapproval/${encodeURIComponent(result.id)}`, { method: 'PUT', headers: { Authorization: `Bearer ${mpToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'cancelled' }) });
      throw new Error('Não foi possível registrar a assinatura. Tente novamente.');
    }
    reservation = null;
    return new Response(JSON.stringify({ init_point: result.init_point }), { headers: { ...CORS, 'Content-Type': 'application/json' } });
  } catch (error) {
    if (reservation && !providerRequestStarted) await admin.from('subscriptions').update({ provider_sub_id: null, updated_at: new Date().toISOString() }).eq('tenant_id', reservation.tenantId).eq('provider_sub_id', reservation.id);
    console.error('create-preapproval:', error instanceof Error ? error.message : 'Erro inesperado');
    const message = reservation && providerRequestStarted ? 'Não foi possível confirmar a criação da assinatura. Entre em contato com o suporte antes de tentar novamente.' : error instanceof Error ? error.message : 'Erro inesperado.';
    return new Response(JSON.stringify({ error: message }), { status: 400, headers: { ...CORS, 'Content-Type': 'application/json' } });
  }
});
