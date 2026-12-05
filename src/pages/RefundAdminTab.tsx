import { useCallback, useEffect, useState } from 'react';
import { ExternalLink, Loader2, RefreshCw } from 'lucide-react';
import { SUPABASE_URL, supabase } from '../lib/supabase';
import { fmtMoney } from '../lib/utils';

type RefundRequest = {
  tenant_id: string;
  tenant_name: string;
  requester_name: string | null;
  requester_email: string | null;
  provider_payment_id: string;
  paid_at: string;
  amount_cents: number;
  requested_at: string;
  confirmed_at: string | null;
  cancellation_confirmed_at: string | null;
};

export default function RefundAdminTab() {
  const [requests, setRequests] = useState<RefundRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    const { data, error: listError } = await supabase.rpc('list_manual_subscription_refunds');
    if (listError) setError('Não foi possível carregar os pedidos de reembolso.');
    else { setRequests((data ?? []) as RefundRequest[]); setError(null); }
    setLoading(false);
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function verify(request: RefundRequest) {
    setChecking(request.tenant_id);
    setError(null);
    setNotice(null);
    try {
      const { data } = await supabase.auth.getSession();
      if (!data.session?.access_token) throw new Error('Sessão expirada. Faça login novamente.');
      const response = await fetch(`${SUPABASE_URL}/functions/v1/refund-subscription`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${data.session.access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ tenant_id: request.tenant_id }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? 'Não foi possível consultar o Mercado Pago.');
      await load();
      setNotice(result.status === 'confirmed' ? 'Reembolso confirmado pelo Mercado Pago e acesso encerrado.' : 'Ainda não há reembolso confirmado. O pedido continua em análise.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Não foi possível consultar o Mercado Pago.');
    } finally {
      setChecking(null);
    }
  }

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-bold text-lg">Pedidos de reembolso</h2>
          <p className="text-sm text-slate-500">Analise os pedidos e faça a devolução manualmente no Mercado Pago.</p>
        </div>
        <button type="button" onClick={() => void load()} className="btn-ghost flex items-center gap-2" disabled={loading}>
          <RefreshCw size={15} className={loading ? 'animate-spin' : ''} /> Atualizar
        </button>
      </div>
      <p className="text-xs text-slate-600 bg-sky-50 border border-sky-100 rounded-xl p-3">Localize o pagamento pelo número informado, confira o cliente e devolva o valor no Mercado Pago. Depois use “Verificar devolução”; o Kalbix só confirmará após consultar o provedor.</p>
      {notice && <p role="status" className="text-sm text-emerald-700">{notice}</p>}
      {error && <p role="alert" className="text-sm text-rose-700">{error}</p>}
      {loading ? <div className="card p-8 text-center text-slate-400"><Loader2 className="animate-spin mx-auto" /></div> : requests.length === 0 ? (
        <p className="card p-6 text-sm text-slate-500">Nenhum pedido de reembolso encontrado.</p>
      ) : requests.map((request) => (
        <article key={request.tenant_id} className="card p-4 space-y-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h3 className="font-bold">{request.tenant_name}</h3>
              <p className="text-sm text-slate-600">Responsável: {request.requester_name || 'Não informado'}{request.requester_email ? ` · ${request.requester_email}` : ''}</p>
            </div>
            <span className={`text-xs font-semibold rounded-full px-2 py-1 ${request.confirmed_at ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-700'}`}>
              {request.confirmed_at ? 'Reembolso confirmado' : 'Em análise'}
            </span>
          </div>
          <div className="text-sm text-slate-600 space-y-1">
            <p>Pagamento Mercado Pago: <strong className="select-all text-slate-900">{request.provider_payment_id}</strong> · {fmtMoney(request.amount_cents)}</p>
            <p>Pago em {new Date(request.paid_at).toLocaleString('pt-BR')} · Pedido em {new Date(request.requested_at).toLocaleString('pt-BR')}</p>
            {!request.cancellation_confirmed_at && <p className="font-semibold text-rose-700">Atenção: cancelamento da renovação ainda não confirmado.</p>}
          </div>
          {!request.confirmed_at && <div className="flex flex-wrap gap-2">
            <a href="https://www.mercadopago.com.br/activities" target="_blank" rel="noreferrer" className="btn-ghost text-sm flex items-center gap-1.5"><ExternalLink size={14} /> Abrir Mercado Pago</a>
            <button type="button" onClick={() => void verify(request)} disabled={checking !== null} className="btn-accent text-sm flex items-center gap-1.5 disabled:opacity-50">
              {checking === request.tenant_id ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />} Verificar devolução
            </button>
          </div>}
        </article>
      ))}
    </section>
  );
}
