create or replace function public.effective_subscription_status(s public.subscriptions)
returns text
language sql
stable
as $$
  select case
    when s.status = 'trialing' and s.trial_ends_at < now() then 'past_due'
    when s.status = 'active' and s.current_period_end < now() then 'past_due'
    else s.status
  end;
$$;

create table if not exists public.subscription_payments (
  provider_invoice_id text primary key,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  provider_sub_id text not null,
  paid_at timestamptz not null,
  amount_cents integer not null,
  created_at timestamptz not null default now()
);

alter table public.subscription_payments enable row level security;
revoke all on public.subscription_payments from public, anon, authenticated;
grant select, insert on public.subscription_payments to service_role;

create or replace function public.apply_subscription_payment(
  p_tenant_id uuid,
  p_provider_sub_id text,
  p_invoice_id text,
  p_paid_at timestamptz,
  p_amount_cents integer
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  current_sub public.subscriptions%rowtype;
  inserted_id text;
  period_start timestamptz;
begin
  if p_amount_cents <> 4990 or p_paid_at is null or p_invoice_id is null then
    raise exception 'Invalid subscription payment';
  end if;

  select * into current_sub from public.subscriptions
  where tenant_id = p_tenant_id and provider_sub_id = p_provider_sub_id
  for update;
  if not found or current_sub.plan <> 'monthly' then
    raise exception 'Subscription not found';
  end if;

  insert into public.subscription_payments (provider_invoice_id, tenant_id, provider_sub_id, paid_at, amount_cents)
  values (p_invoice_id, p_tenant_id, p_provider_sub_id, p_paid_at, p_amount_cents)
  on conflict (provider_invoice_id) do nothing
  returning provider_invoice_id into inserted_id;
  if inserted_id is null then
    return;
  end if;

  period_start := greatest(p_paid_at, coalesce(current_sub.current_period_end, p_paid_at));
  update public.subscriptions
  set status = 'active', current_period_end = period_start + interval '1 month', updated_at = now()
  where tenant_id = p_tenant_id and provider_sub_id = p_provider_sub_id;
end;
$$;

revoke all on function public.apply_subscription_payment(uuid, text, text, timestamptz, integer) from public, anon, authenticated;
grant execute on function public.apply_subscription_payment(uuid, text, text, timestamptz, integer) to service_role;
