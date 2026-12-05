import { useCallback, useEffect, useState } from 'react';
import { CreditCard, ExternalLink, Loader2, RefreshCw } from 'lucide-react';
import { SUPABASE_URL, supabase } from '../lib/supabase';
import { fmtMoney } from '../lib/utils';
import { SUB_STATUS_META, effectiveSubStatus, type Subscription } from '../lib/types';

const MONTHLY_PRICE_CENTS = 4990;

function daysLeft(iso: string | null): number | null {
  if (!iso) return null;
  return Math.max(0, Math.ceil((new Date(iso).getTime() - Date.now()) / 86_400_000));
}

export function useSubscription() {
  const [sub, setSub] = useState<Subscription | null>(null);
  const [loaded, setLoaded] = useState(false);
  const reload = async () => {
    setLoaded(false);
    const { data } = await supabase.from('subscriptions').select('*').maybeSingle();
    setSub((data as Subscription) ?? null);
    setLoaded(true);
  };
  return { sub, loaded, reload };
}

export function isPanelBlocked(sub: Subscription | null): boolean {
  if (!sub) return false;
  return !['trialing', 'active'].includes(effectiveSubStatus(sub));
}

export default function SubscriptionTab({ sub, onRefresh, blocking = false }: {
  sub: Subscription | null;
  onRefresh: () => void;
  blocking?: boolean;
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [refund, setRefund] = useState<{ eligible: boolean; deadline: string | null; requested_at: string | null; confirmed_at: string | null } | null>(null);
  const refreshRefund = useCallback(async () => {
    const { data, error: refundError } = await supabase.rpc('subscription_refund_status');
    if (!refundError) setRefund(data?.[0] ?? null);
  }, []);
  useEffect(() => { void refreshRefund(); }, [refreshRefund, sub?.updated_at]);
  const status = sub ? effectiveSubStatus(sub) : 'trialing';
  const meta = SUB_STATUS_META[status];
  const left = daysLeft(sub?.trial_ends_at ?? null);
  const permanent = sub?.status === 'active' && sub?.plan === 'permanente';
  const activeSubscription = status === 'active' && !!sub?.provider_sub_id;

  async function subscribe() {
    setLoading(true);
    setError(null);
    try {
      const { data: session } = await supabase.auth.getSession();
      const token = session.session?.access_token;
      if (!token) throw new Error('Sessão expirada — faça login novamente.');
      const res = await fetch(`${SUPABASE_URL}/functions/v1/create-preapproval`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: '{}',
      });
      const json = await res.json();
      if (!res.ok || !json.init_point) throw new Error(json.error ?? 'Falha ao abrir a assinatura.');
      const checkout = new URL(json.init_point);
      if (checkout.protocol !== 'https:' || !/(^|\.)mercadopago\.com(\.br)?$/.test(checkout.hostname)) throw new Error('O endereço de pagamento não é válido.');
      window.location.assign(checkout.toString());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Erro inesperado.');
      setLoading(false);
    }
  }

  async function manageSubscription(action: 'cancel' | 'refund') {
    const prompt = action === 'cancel'
      ? 'Cancelar a renovação? O acesso continuará até o fim do período pago. Este cancelamento não solicita reembolso.'
      : 'Solicitar o reembolso integral do primeiro pagamento? O pedido será analisado manualmente. A renovação será cancelada e o acesso encerrado após a confirmação do reembolso.';
    if (!window.confirm(prompt)) return;
    setLoading(true);
    setError(null);
    setMessage(null);
    try {
      const { data: session } = await supabase.auth.getSession();
      const token = session.session?.access_token;
      if (!token) throw new Error('Sessão expirada — faça login novamente.');
      const endpoint = action === 'cancel' ? 'cancel-subscription' : 'refund-subscription';
      const response = await fetch(`${SUPABASE_URL}/functions/v1/${endpoint}`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}',
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? 'Não foi possível concluir a solicitação.');
      setMessage(action === 'cancel' ? 'Renovação cancelada. Seu acesso continua até o fim do período pago.' : result.status === 'confirmed' ? 'Reembolso confirmado pelo Mercado Pago. O acesso foi encerrado.' : 'Pedido registrado e em análise. O reembolso ainda não foi concluído.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Erro inesperado.');
    } finally {
      onRefresh();
      await refreshRefund();
      setLoading(false);
    }
  }

  return (
    <div className={blocking ? 'max-w-md mx-auto mt-10' : 'max-w-lg'}>
      {blocking && (
        <div className="card p-6 text-center mb-4">
          <h1 className="text-lg font-bold">Sua assinatura precisa de atenção</h1>
          <p className="text-sm text-slate-500 mt-1">Assine ou regularize seu pagamento para continuar usando o painel. Sua página de agendamento continua no ar.</p>
        </div>
      )}
      <div className="card p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="font-bold flex items-center gap-2"><CreditCard size={17} className="text-slate-400" /> Assinatura</h2>
          {sub && <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ${meta.cls}`}>{meta.label}</span>}
        </div>
        {status === 'trialing' && left !== null && (
          <p className="text-xs text-sky-700 bg-sky-50 border border-sky-100 rounded-lg px-3 py-2">Teste grátis: {left} {left === 1 ? 'dia restante' : 'dias restantes'}.</p>
        )}
        <div className="rounded-xl border border-amber-400 bg-amber-50/60 p-3.5">
          <p className="text-sm font-bold">{permanent ? 'Licença Permanente — Agenda' : 'Plano Mensal — Agenda'}</p>
          <p className="text-xs text-slate-600 mt-1">{permanent ? 'Licença permanente ativa, sem cobranças futuras.' : `${fmtMoney(MONTHLY_PRICE_CENTS)} por mês · cobrança recorrente pelo Mercado Pago`}</p>
        </div>
        {!permanent && (
          <div className="text-xs text-slate-500 space-y-1">
            <p>A assinatura é gerenciada no Mercado Pago. O acesso será liberado após a confirmação do pagamento.</p>
            <p>Você pode cancelar a renovação a qualquer momento e usar a agenda até o fim do período pago. Em até 7 dias após o primeiro pagamento, você pode solicitar o reembolso integral para análise manual; após confirmado, o acesso é encerrado. O prazo para receber o valor depende do meio de pagamento.</p>
          </div>
        )}
        {sub?.cancellation_confirmed_at && (
          <p className="text-xs text-sky-700 bg-sky-50 border border-sky-100 rounded-lg px-3 py-2">
            Renovação cancelada.{sub.current_period_end && status === 'active' ? ` Acesso disponível até ${new Date(sub.current_period_end).toLocaleDateString('pt-BR')}.` : ' Não haverá nova cobrança.'}
          </p>
        )}
        {sub?.cancellation_requested_at && !sub.cancellation_confirmed_at && (
          <p className="text-xs text-amber-700 bg-amber-50 rounded-lg px-3 py-2">Cancelamento em verificação. Tente novamente para confirmar.</p>
        )}
        {refund?.requested_at && !refund.confirmed_at && (
          <p className="text-xs text-amber-700 bg-amber-50 rounded-lg px-3 py-2">Pedido de reembolso em análise. A devolução ainda não foi confirmada. Você pode acompanhar a confirmação abaixo.</p>
        )}
        {refund?.confirmed_at && <p className="text-xs text-emerald-700">Reembolso confirmado. O acesso desta assinatura foi encerrado.</p>}
        {refund?.eligible && refund.deadline && <p className="text-xs text-slate-600">Reembolso do primeiro pagamento disponível até {new Date(refund.deadline).toLocaleString('pt-BR')}.</p>}
        {(status === 'past_due' || status === 'suspended') && (
          <p className="text-xs text-amber-700 bg-amber-50 border border-amber-100 rounded-lg px-3 py-2">Pagamento pendente. Regularize a assinatura no Mercado Pago.</p>
        )}
        {!permanent && !activeSubscription && !(refund?.requested_at && !refund.confirmed_at) && (
          <button type="button" onClick={subscribe} disabled={loading} className="btn-accent w-full py-3 flex items-center justify-center gap-2">
            {loading ? <Loader2 size={16} className="animate-spin" /> : <CreditCard size={16} />}
            Assinar por {fmtMoney(MONTHLY_PRICE_CENTS)} por mês
          </button>
        )}
        {sub?.plan === 'monthly' && sub.provider_sub_id && !sub.provider_sub_id.startsWith('creating:') && !sub.cancellation_confirmed_at && (
          <button type="button" onClick={() => void manageSubscription('cancel')} disabled={loading} className="btn-ghost w-full py-2.5 text-sm">Cancelar renovação</button>
        )}
        {(refund?.eligible || (refund?.requested_at && !refund.confirmed_at)) && (
          <button type="button" onClick={() => void manageSubscription('refund')} disabled={loading} className="w-full py-2.5 text-sm text-rose-700 border border-rose-200 rounded-xl hover:bg-rose-50 disabled:opacity-50">
            {refund.requested_at ? 'Verificar pedido de reembolso' : 'Solicitar reembolso do primeiro pagamento'}
          </button>
        )}
        {sub?.provider_sub_id && !sub.provider_sub_id.startsWith('creating:') && (
          <a href="https://www.mercadopago.com.br/subscriptions" target="_blank" rel="noreferrer" className="btn-ghost w-full py-2.5 text-sm flex items-center justify-center gap-2">
            <ExternalLink size={14} /> Gerenciar assinatura no Mercado Pago
          </a>
        )}
        <button type="button" onClick={onRefresh} className="w-full text-xs text-slate-400 hover:text-slate-600 flex items-center justify-center gap-1.5">
          <RefreshCw size={12} /> Já paguei — atualizar status
        </button>
        {message && <p role="status" className="text-xs text-emerald-700">{message}</p>}
        {error && <p role="alert" className="text-xs text-rose-600">{error}</p>}
      </div>
    </div>
  );
}
