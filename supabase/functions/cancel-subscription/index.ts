import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

Deno.serve(async (req) => {
  const headers = { ...CORS, 'Content-Type': 'application/json' };
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return new Response(JSON.stringify({ error: 'Método não permitido.' }), { status: 405, headers });

  try {
    const token = Deno.env.get('MP_ACCESS_TOKEN');
    if (!token) throw new Error('Cancelamento temporariamente indisponível.');
    const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    const session = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
    const { data: userData, error: userError } = await admin.auth.getUser(session);
    if (userError || !userData.user) throw new Error('Sessão inválida. Faça login novamente.');
    const { data: profile, error: profileError } = await admin.from('profiles').select('tenant_id, role').eq('user_id', userData.user.id).not('tenant_id', 'is', null).maybeSingle();
    if (profileError || !profile?.tenant_id || profile.role !== 'owner') throw new Error('Somente o responsável pelo estabelecimento pode cancelar a assinatura.');
    const { data: subscription, error: subError } = await admin.from('subscriptions').select('*').eq('tenant_id', profile.tenant_id).maybeSingle();
    if (subError || !subscription || subscription.plan !== 'monthly' || !subscription.provider_sub_id || subscription.provider_sub_id.startsWith('creating:')) throw new Error('Não há uma assinatura mensal disponível para cancelamento.');
    const subscriptionId = String(subscription.provider_sub_id);
    const mpHeaders = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const address = `https://api.mercadopago.com/preapproval/${encodeURIComponent(subscriptionId)}`;
    const lookup = await fetch(address, { headers: mpHeaders });
    if (!lookup.ok) throw new Error('Não foi possível consultar a assinatura. Tente novamente.');
    const current = await lookup.json();
    if (String(current.id) !== subscriptionId || current.external_reference !== `${profile.tenant_id}|subscription`) throw new Error('Não foi possível verificar a assinatura.');
    if (!subscription.cancellation_requested_at) {
      const { data: saved, error: saveError } = await admin.from('subscriptions').update({ cancellation_requested_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq('tenant_id', profile.tenant_id).eq('provider_sub_id', subscriptionId).is('cancellation_requested_at', null).select('tenant_id').maybeSingle();
      if (saveError) throw new Error('Não foi possível registrar o pedido de cancelamento.');
      if (!saved) throw new Error('O cancelamento está em andamento. Atualize e tente novamente.');
    }
    if (current.status !== 'cancelled' && current.status !== 'canceled') {
      const cancelled = await fetch(address, { method: 'PUT', headers: mpHeaders, body: JSON.stringify({ status: 'cancelled' }) });
      if (!cancelled.ok) throw new Error('Não foi possível confirmar o cancelamento. Tente novamente para consultar o resultado.');
    }
    const confirmation = await fetch(address, { headers: mpHeaders });
    if (!confirmation.ok) throw new Error('Cancelamento em verificação. Atualize e tente novamente.');
    const result = await confirmation.json();
    if (String(result.id) !== subscriptionId || result.external_reference !== `${profile.tenant_id}|subscription` || !['cancelled', 'canceled'].includes(result.status)) throw new Error('Cancelamento ainda não confirmado. Tente novamente.');
    const { data: saved, error: saveError } = await admin.from('subscriptions').update({ status: 'cancelled', cancellation_confirmed_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq('tenant_id', profile.tenant_id).eq('provider_sub_id', subscriptionId).select('current_period_end').maybeSingle();
    if (saveError || !saved) throw new Error('Cancelamento confirmado pelo Mercado Pago, mas a atualização local está pendente. Tente novamente.');
    return new Response(JSON.stringify({ cancelled: true, current_period_end: saved.current_period_end }), { headers });
  } catch (error) {
    console.error('cancel-subscription:', error instanceof Error ? error.message : 'Erro inesperado');
    return new Response(JSON.stringify({ error: error instanceof Error ? error.message : 'Erro inesperado.' }), { status: 400, headers });
  }
});
