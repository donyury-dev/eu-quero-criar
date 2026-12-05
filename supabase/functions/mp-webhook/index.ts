// Edge Function: mp-webhook
// Recebe notificações do Mercado Pago sobre a assinatura (preapproval) e
// atualiza o status em public.subscriptions.
//
// Secrets necessários: MP_ACCESS_TOKEN
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const STATUS_MAP: Record<string, string> = {
  authorized: 'active',
  paused: 'suspended',
  cancelled: 'cancelled',
};

function mapStatus(raw: string, nextCharge?: string): { status: string; current_period_end: string | null } {
  const base = STATUS_MAP[raw] ?? 'past_due';
  return { status: base, current_period_end: nextCharge ?? null };
}

Deno.serve(async (req) => {
  const MP_TOKEN = Deno.env.get('MP_ACCESS_TOKEN');
  if (!MP_TOKEN) return new Response('Pagamento não configurado', { status: 503 });

  const url = new URL(req.url);
  // Mercado Pago pode notificar por query (?type=&data.id=) ou por corpo JSON
  let notifId = url.searchParams.get('data.id') ?? url.searchParams.get('id');
  let type = url.searchParams.get('type') ?? url.searchParams.get('topic');

  try {
    const body = await req.json();
    type = body?.type ?? body?.topic ?? type;
    notifId = body?.data?.id != null ? String(body.data.id) : notifId;
  } catch {
  }

  if (!notifId) return new Response('ok');

  if (type === 'subscription_authorized_payment') {
    const secret = Deno.env.get('MP_WEBHOOK_SECRET');
    if (!secret) return new Response('Webhook não configurado', { status: 503 });
    if (!await validSignature(req, notifId, secret)) return new Response('Assinatura inválida', { status: 401 });
    return handleSubscriptionPayment(notifId, MP_TOKEN);
  }
  if (type === 'payment') return handlePayment(notifId, MP_TOKEN);
  if (!type || type === 'subscription_preapproval') return handlePreapproval(notifId, MP_TOKEN);
  return new Response('ok');
});

async function validSignature(req: Request, id: string, secret: string): Promise<boolean> {
  const signature = req.headers.get('x-signature') ?? '';
  const requestId = req.headers.get('x-request-id');
  const fields = new Map(signature.split(',').map((part) => {
    const separator = part.indexOf('=');
    return [part.slice(0, separator).trim(), part.slice(separator + 1).trim()];
  }));
  const timestamp = fields.get('ts');
  const digest = fields.get('v1');
  if (!requestId || !timestamp || !/^\d+$/.test(timestamp) || !digest || !/^[a-f0-9]{64}$/i.test(digest)) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const bytes = new Uint8Array(digest.match(/.{2}/g)!.map((part) => parseInt(part, 16)));
  const manifest = `id:${id.toLowerCase()};request-id:${requestId};ts:${timestamp};`;
  return crypto.subtle.verify('HMAC', key, bytes, new TextEncoder().encode(manifest));
}

async function handleSubscriptionPayment(invoiceId: string, token: string): Promise<Response> {
  try {
    const headers = { Authorization: `Bearer ${token}` };
    const invoiceResponse = await fetch(`https://api.mercadopago.com/authorized_payments/${encodeURIComponent(invoiceId)}`, { headers });
    if (!invoiceResponse.ok) throw new Error('Não foi possível consultar a fatura.');
    const invoice = await invoiceResponse.json();
    if (String(invoice?.id) !== invoiceId || !invoice?.preapproval_id || !invoice?.payment?.id || invoice.payment.status !== 'approved') return new Response('ok');
    const preapprovalResponse = await fetch(`https://api.mercadopago.com/preapproval/${encodeURIComponent(invoice.preapproval_id)}`, { headers });
    if (!preapprovalResponse.ok) throw new Error('Não foi possível consultar a assinatura.');
    const preapproval = await preapprovalResponse.json();
    const reference = String(preapproval.external_reference ?? '');
    if (!reference.endsWith('|subscription')) return new Response('ok');
    const tenantId = reference.slice(0, -'|subscription'.length);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tenantId)) return new Response('ok');
    const paymentResponse = await fetch(`https://api.mercadopago.com/v1/payments/${encodeURIComponent(invoice.payment.id)}`, { headers });
    if (!paymentResponse.ok) throw new Error('Não foi possível consultar o pagamento.');
    const payment = await paymentResponse.json();
    if (payment.status !== 'approved' || payment.currency_id !== 'BRL' || Math.round(Number(payment.transaction_amount) * 100) !== 4990 || !payment.date_approved) return new Response('ok');

    const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    const { error } = await admin.rpc('apply_subscription_payment', {
      p_tenant_id: tenantId,
      p_provider_sub_id: String(invoice.preapproval_id),
      p_invoice_id: String(invoice.id),
      p_payment_id: String(invoice.payment.id),
      p_paid_at: payment.date_approved,
      p_amount_cents: 4990,
    });
    if (error) throw new Error(`Falha ao registrar pagamento: ${error.message}`);
    return new Response('ok');
  } catch (error) {
    console.error('subscription payment:', error instanceof Error ? error.message : 'Erro inesperado');
    return new Response('retry', { status: 500 });
  }
}

async function handlePreapproval(preapprovalId: string, MP_TOKEN: string): Promise<Response> {
  try {
    const mpRes = await fetch(`https://api.mercadopago.com/preapproval/${preapprovalId}`, {
      headers: { 'Authorization': `Bearer ${MP_TOKEN}` },
    });
    const pre = await mpRes.json();
    if (!mpRes.ok || !pre?.external_reference) return new Response('retry', { status: 500 });
    if (String(pre.external_reference).endsWith('|subscription')) {
      if (String(pre.id) !== preapprovalId || !['cancelled', 'canceled'].includes(pre.status)) return new Response('ok');
      const tenantId = String(pre.external_reference).slice(0, -'|subscription'.length);
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tenantId)) return new Response('ok');
      const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
      const { error } = await admin.from('subscriptions').update({ status: 'cancelled', cancellation_confirmed_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq('tenant_id', tenantId).eq('provider_sub_id', preapprovalId);
      if (error) throw new Error('Não foi possível registrar o cancelamento.');
      return new Response('ok');
    }

    const tenantId: string = pre.external_reference;
    const payerEmail: string | null = pre.payer_email ?? null;
    const { status, current_period_end } = mapStatus(pre.status ?? '', pre.next_charge_date ?? null);

    const supabaseAdmin = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    );

    await supabaseAdmin
      .from('subscriptions')
      .upsert(
        {
          tenant_id: tenantId,
          provider: 'mercopago',
          provider_sub_id: preapprovalId,
          status,
          current_period_end,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'tenant_id' },
      );

    // Registro simples de auditoria (opcional; falha silenciosa)
    void payerEmail;
    return new Response('ok');
  } catch {
    return new Response('retry', { status: 500 });
  }
}

async function handlePayment(paymentId: string, MP_TOKEN: string): Promise<Response> {
  try {
    const mpRes = await fetch(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
      headers: { 'Authorization': `Bearer ${MP_TOKEN}` },
    });
    const pay = await mpRes.json();
    if (!mpRes.ok || !pay?.external_reference) return new Response('ok');
    if (pay.status !== 'approved') return new Response('ok');

    const externalRef: string = String(pay.external_reference);
    if (externalRef.endsWith('|subscription')) return new Response('ok');
    const supabaseAdmin = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    );
    const now = new Date();

    // Aluguel do editor: external_reference "<tenant_id>|editor"
    if (externalRef.endsWith('|editor')) {
      const tenantId = externalRef.replace(/\|editor$/, '');
      const { data: access } = await supabaseAdmin
        .from('editor_access')
        .select('included_until, plan')
        .eq('tenant_id', tenantId)
        .maybeSingle();
      const current = access?.included_until ? new Date(`${access.included_until}T23:59:59`) : null;
      const base = current && current > now ? current : now;
      const end = new Date(base.getTime() + 30 * 86_400_000);
      const { error: upsertErr } = await supabaseAdmin
        .from('editor_access')
        .upsert(
          {
            tenant_id: tenantId,
            plan: access?.plan ?? 'agenda',
            included_until: end.toISOString().slice(0, 10),
            manual_revoked: false,
            updated_at: now.toISOString(),
          },
          { onConflict: 'tenant_id' },
        );
      if (upsertErr) console.error('editor_access upsert:', upsertErr.message);
      return new Response('ok');
    }

    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(externalRef)) return new Response('ok');
    if (String(pay.id) !== paymentId || pay.currency_id !== 'BRL' || Math.round(Number(pay.transaction_amount) * 100) !== 4990) return new Response('ok');

    const { data: updated, error } = await supabaseAdmin.from('subscriptions').update({
      provider: 'mercopago',
      plan: 'permanente',
      price_cents: 4990,
      status: 'active',
      current_period_end: new Date(now.getTime() + 100 * 365 * 86_400_000).toISOString(),
      updated_at: now.toISOString(),
    }).eq('tenant_id', externalRef).is('provider_sub_id', null).neq('plan', 'permanente').select('tenant_id').maybeSingle();
    if (error) throw new Error('Não foi possível registrar a licença anterior.');
    if (updated) return new Response('ok');

    const { data: existing, error: lookupError } = await supabaseAdmin.from('subscriptions').select('plan, status').eq('tenant_id', externalRef).maybeSingle();
    if (lookupError || existing?.plan !== 'permanente' || existing.status !== 'active') throw new Error('Pagamento anterior requer conciliação.');
    return new Response('ok');
  } catch (error) {
    console.error('payment:', error instanceof Error ? error.message : 'Erro inesperado');
    return new Response('retry', { status: 500 });
  }
}
