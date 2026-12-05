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
    const mpToken = Deno.env.get('MP_ACCESS_TOKEN');
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!mpToken || !supabaseUrl || !serviceKey) throw new Error('Reembolso temporariamente indisponível.');
    const admin = createClient(supabaseUrl, serviceKey);
    const authorization = req.headers.get('Authorization') ?? '';
    const { data: userData, error: userError } = await admin.auth.getUser(authorization.replace(/^Bearer\s+/i, ''));
    if (userError || !userData.user) throw new Error('Sessão inválida. Faça login novamente.');
    const body = await req.json().catch(() => ({}));
    const reviewing = typeof body.tenant_id === 'string';
    let tenantId: string;
    let request;
    if (reviewing) {
      const email = userData.user.email?.toLowerCase();
      if (!email) throw new Error('Acesso restrito ao administrador da plataforma.');
      const { data: platformAdmin, error: adminError } = await admin.from('app_admins').select('email').eq('email', email).maybeSingle();
      if (adminError || !platformAdmin) throw new Error('Acesso restrito ao administrador da plataforma.');
      tenantId = body.tenant_id;
      const { data, error } = await admin.from('subscription_refund_requests').select('*').eq('tenant_id', tenantId).maybeSingle();
      if (error || !data) throw new Error('Pedido de reembolso não encontrado.');
      request = data;
    } else {
      const { data: profile, error: profileError } = await admin.from('profiles').select('tenant_id, role').eq('user_id', userData.user.id).not('tenant_id', 'is', null).maybeSingle();
      if (profileError || !profile?.tenant_id || profile.role !== 'owner') throw new Error('Somente o responsável pelo estabelecimento pode solicitar o reembolso.');
      tenantId = profile.tenant_id;
      const { data, error } = await admin.rpc('begin_manual_subscription_refund', { p_tenant_id: tenantId, p_user_id: userData.user.id });
      if (error || !data) throw new Error(error?.message ?? 'Não foi possível registrar o pedido de reembolso.');
      request = data;
    }
    if (request.confirmed_at) return new Response(JSON.stringify({ status: 'confirmed' }), { headers });

    const mpHeaders = { Authorization: `Bearer ${mpToken}`, 'Content-Type': 'application/json' };
    const invoiceResponse = await fetch(`https://api.mercadopago.com/authorized_payments/${encodeURIComponent(request.provider_invoice_id)}`, { headers: mpHeaders });
    if (!invoiceResponse.ok) throw new Error('Pedido registrado. Não foi possível verificar o pagamento; tente novamente.');
    const invoice = await invoiceResponse.json();
    if (String(invoice.id) !== request.provider_invoice_id || String(invoice.preapproval_id) !== request.provider_sub_id || String(invoice.payment?.id) !== request.provider_payment_id) throw new Error('Pedido registrado. Não foi possível confirmar o vínculo do pagamento; procure o suporte.');
    const historyResponse = await fetch(`https://api.mercadopago.com/authorized_payments/search?preapproval_id=${encodeURIComponent(request.provider_sub_id)}`, { headers: mpHeaders });
    if (!historyResponse.ok) throw new Error('Pedido registrado. Não foi possível verificar o histórico de pagamentos; tente novamente.');
    const history = await historyResponse.json();
    if (!Array.isArray(history.results) || !Number.isInteger(history.paging?.total) || history.paging.total > history.results.length) throw new Error('Pedido registrado. O histórico de pagamentos está incompleto; procure o suporte.');
    const paidInvoices = history.results.filter((item: { preapproval_id?: string; payment?: { id?: string | number; status?: string } }) => String(item.preapproval_id) === request.provider_sub_id && item.payment?.id && ['approved', 'refunded'].includes(item.payment.status ?? ''));
    if (paidInvoices.length !== 1 || String(paidInvoices[0].payment.id) !== request.provider_payment_id) throw new Error('Pedido registrado. O histórico do primeiro pagamento precisa ser verificado pelo suporte.');
    if (reviewing) {
      const { data: subscription, error } = await admin.from('subscriptions').select('provider_sub_id, cancellation_confirmed_at').eq('tenant_id', tenantId).maybeSingle();
      if (error || subscription?.provider_sub_id !== request.provider_sub_id || !subscription.cancellation_confirmed_at) throw new Error('O cancelamento da renovação ainda não foi confirmado. O responsável deve tentar novamente na aba Assinatura.');
    } else {
      const cancellation = await fetch(`${supabaseUrl}/functions/v1/cancel-subscription`, { method: 'POST', headers: { Authorization: authorization, 'Content-Type': 'application/json' }, body: '{}' });
      if (!cancellation.ok) throw new Error('Pedido registrado. O cancelamento ainda não foi confirmado; tente novamente.');
    }

    const paymentUrl = `https://api.mercadopago.com/v1/payments/${encodeURIComponent(request.provider_payment_id)}`;
    const paymentResponse = await fetch(paymentUrl, { headers: mpHeaders });
    if (!paymentResponse.ok) throw new Error('Pedido registrado. Não foi possível consultar o pagamento; tente novamente.');
    const payment = await paymentResponse.json();
    if (String(payment.id) !== request.provider_payment_id || payment.currency_id !== 'BRL' || Math.round(Number(payment.transaction_amount) * 100) !== 4990) throw new Error('Pedido registrado. Não foi possível verificar o pagamento; procure o suporte.');
    let refundId: string | null = null;
    if (payment.status === 'approved') {
      return new Response(JSON.stringify({ status: 'pending' }), { headers });
    } else if (payment.status === 'refunded') {
      const refundsResponse = await fetch(`${paymentUrl}/refunds`, { headers: mpHeaders });
      if (!refundsResponse.ok) throw new Error('Pedido registrado. A confirmação do reembolso está pendente; tente novamente.');
      const refunds = await refundsResponse.json();
      const refund = Array.isArray(refunds) ? refunds.find((item) => String(item.payment_id) === request.provider_payment_id && item.status === 'approved' && Math.round(Number(item.amount) * 100) === 4990 && item.id) : null;
      if (refund) refundId = String(refund.id);
    }
    if (!refundId) throw new Error('Pedido registrado. O reembolso ainda não foi confirmado; tente novamente ou procure o suporte.');
    const { error: confirmationError } = await admin.rpc('confirm_subscription_refund', { p_tenant_id: tenantId, p_payment_id: request.provider_payment_id, p_refund_id: refundId });
    if (confirmationError) throw new Error('Reembolso confirmado pelo Mercado Pago, mas a atualização local está pendente. Tente novamente.');
    return new Response(JSON.stringify({ status: 'confirmed' }), { headers });
  } catch (error) {
    console.error('refund-subscription:', error instanceof Error ? error.message : 'Erro inesperado');
    return new Response(JSON.stringify({ error: error instanceof Error ? error.message : 'Erro inesperado.' }), { status: 400, headers });
  }
});
