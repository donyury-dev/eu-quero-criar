alter table public.subscriptions
  add column if not exists cancellation_requested_at timestamptz,
  add column if not exists cancellation_confirmed_at timestamptz;

create or replace function public.effective_subscription_status(s public.subscriptions)
returns text
language sql
stable
as $$
  select case
    when s.status = 'trialing' and s.trial_ends_at < now() then 'past_due'
    when s.status = 'active' and s.current_period_end < now() then 'past_due'
    when s.status = 'cancelled' and s.plan = 'monthly'
      and s.cancellation_confirmed_at is not null and s.current_period_end > now() then 'active'
    else s.status
  end;
$$;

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
  set status = case when cancellation_confirmed_at is not null then 'cancelled' else 'active' end,
      current_period_end = period_start + interval '1 month', updated_at = now()
  where tenant_id = p_tenant_id and provider_sub_id = p_provider_sub_id;
end;
$$;
