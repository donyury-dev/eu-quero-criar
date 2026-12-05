alter table public.subscription_payments add column if not exists provider_payment_id text;
create unique index if not exists subscription_payments_provider_payment_id_key on public.subscription_payments(provider_payment_id) where provider_payment_id is not null;

create table if not exists public.subscription_refund_requests (
  tenant_id uuid primary key references public.tenants(id) on delete cascade,
  provider_invoice_id text not null references public.subscription_payments(provider_invoice_id),
  provider_payment_id text not null,
  provider_sub_id text not null,
  idempotency_key uuid not null default gen_random_uuid(),
  requested_at timestamptz not null default now(),
  confirmed_at timestamptz,
  provider_refund_id text
);
alter table public.subscription_refund_requests enable row level security;
revoke all on public.subscription_refund_requests from public, anon, authenticated;
grant select, insert, update on public.subscription_refund_requests to service_role;

drop function if exists public.apply_subscription_payment(uuid, text, text, timestamptz, integer);

create or replace function public.apply_subscription_payment(
  p_tenant_id uuid, p_provider_sub_id text, p_invoice_id text,
  p_payment_id text, p_paid_at timestamptz, p_amount_cents integer
)
returns void language plpgsql security definer set search_path = public as $$
declare
  current_sub public.subscriptions%rowtype;
  inserted_id text;
  period_start timestamptz;
begin
  if p_amount_cents <> 4990 or p_paid_at is null or p_invoice_id is null or p_payment_id is null then
    raise exception 'Invalid subscription payment';
  end if;
  select * into current_sub from public.subscriptions
    where tenant_id = p_tenant_id and provider_sub_id = p_provider_sub_id for update;
  if not found or current_sub.plan <> 'monthly' then raise exception 'Subscription not found'; end if;
  insert into public.subscription_payments (provider_invoice_id, provider_payment_id, tenant_id, provider_sub_id, paid_at, amount_cents)
    values (p_invoice_id, p_payment_id, p_tenant_id, p_provider_sub_id, p_paid_at, p_amount_cents)
    on conflict (provider_invoice_id) do nothing returning provider_invoice_id into inserted_id;
  if inserted_id is null then return; end if;
  if exists (select 1 from public.subscription_refund_requests where tenant_id = p_tenant_id and provider_sub_id = p_provider_sub_id and confirmed_at is not null) then return; end if;
  period_start := greatest(p_paid_at, coalesce(current_sub.current_period_end, p_paid_at));
  update public.subscriptions
    set status = case when cancellation_confirmed_at is not null then 'cancelled' else 'active' end,
        current_period_end = period_start + interval '1 month', updated_at = now()
    where tenant_id = p_tenant_id and provider_sub_id = p_provider_sub_id;
end;
$$;
revoke all on function public.apply_subscription_payment(uuid, text, text, text, timestamptz, integer) from public, anon, authenticated;
grant execute on function public.apply_subscription_payment(uuid, text, text, text, timestamptz, integer) to service_role;

create or replace function public.begin_subscription_refund(p_tenant_id uuid)
returns public.subscription_refund_requests language plpgsql security definer set search_path = public as $$
declare
  sub public.subscriptions%rowtype;
  payment public.subscription_payments%rowtype;
  request public.subscription_refund_requests%rowtype;
begin
  select * into sub from public.subscriptions where tenant_id = p_tenant_id for update;
  if not found or sub.plan <> 'monthly' then raise exception 'Assinatura mensal não encontrada.'; end if;
  select * into request from public.subscription_refund_requests where tenant_id = p_tenant_id;
  if found then return request; end if;
  select * into payment from public.subscription_payments where tenant_id = p_tenant_id order by paid_at, provider_invoice_id limit 1;
  if not found or payment.provider_payment_id is null then raise exception 'O primeiro pagamento ainda não foi confirmado. Atualize e tente novamente.'; end if;
  if payment.provider_sub_id is distinct from sub.provider_sub_id then raise exception 'O primeiro pagamento não pertence à assinatura atual. Entre em contato com o suporte.'; end if;
  if payment.paid_at > now() or payment.paid_at + interval '7 days' < now() then raise exception 'O prazo de 7 dias para solicitar o reembolso do primeiro pagamento terminou.'; end if;
  insert into public.subscription_refund_requests (tenant_id, provider_invoice_id, provider_payment_id, provider_sub_id)
    values (p_tenant_id, payment.provider_invoice_id, payment.provider_payment_id, payment.provider_sub_id)
    returning * into request;
  return request;
end;
$$;
revoke all on function public.begin_subscription_refund(uuid) from public, anon, authenticated;
grant execute on function public.begin_subscription_refund(uuid) to service_role;

create or replace function public.confirm_subscription_refund(p_tenant_id uuid, p_payment_id text, p_refund_id text)
returns void language plpgsql security definer set search_path = public as $$
declare
  request public.subscription_refund_requests%rowtype;
begin
  perform 1 from public.subscriptions where tenant_id = p_tenant_id for update;
  select * into request from public.subscription_refund_requests where tenant_id = p_tenant_id and provider_payment_id = p_payment_id for update;
  if not found then raise exception 'Refund request not found'; end if;
  update public.subscription_refund_requests set confirmed_at = coalesce(confirmed_at, now()), provider_refund_id = coalesce(provider_refund_id, p_refund_id) where tenant_id = p_tenant_id;
  update public.subscriptions set status = 'cancelled', current_period_end = now(), updated_at = now()
    where tenant_id = p_tenant_id and provider_sub_id = request.provider_sub_id;
end;
$$;
revoke all on function public.confirm_subscription_refund(uuid, text, text) from public, anon, authenticated;
grant execute on function public.confirm_subscription_refund(uuid, text, text) to service_role;

create or replace function public.subscription_refund_status()
returns table(eligible boolean, deadline timestamptz, requested_at timestamptz, confirmed_at timestamptz)
language sql stable security definer set search_path = public as $$
  select p.provider_payment_id is not null and p.provider_sub_id = s.provider_sub_id
      and p.paid_at <= now() and p.paid_at + interval '7 days' >= now() and r.tenant_id is null,
    p.paid_at + interval '7 days',
    case when r.provider_sub_id = s.provider_sub_id then r.requested_at end,
    case when r.provider_sub_id = s.provider_sub_id then r.confirmed_at end
  from public.subscriptions s
  left join lateral (select * from public.subscription_payments where tenant_id = s.tenant_id order by paid_at, provider_invoice_id limit 1) p on true
  left join public.subscription_refund_requests r on r.tenant_id = s.tenant_id
  where public.is_owner(s.tenant_id) and s.plan = 'monthly';
$$;
revoke all on function public.subscription_refund_status() from public, anon;
grant execute on function public.subscription_refund_status() to authenticated;
