alter table public.subscription_refund_requests
  add column if not exists requested_by uuid references auth.users(id) on delete set null,
  add column if not exists requester_name text,
  add column if not exists requester_email text;

create or replace function public.begin_manual_subscription_refund(p_tenant_id uuid, p_user_id uuid)
returns public.subscription_refund_requests language plpgsql security definer set search_path = public as $$
declare
  request public.subscription_refund_requests%rowtype;
  owner_profile public.profiles%rowtype;
  owner_email text;
begin
  select * into owner_profile from public.profiles
    where tenant_id = p_tenant_id and user_id = p_user_id and role = 'owner';
  if not found then raise exception 'Somente o responsável pode solicitar o reembolso.'; end if;
  select email into owner_email from auth.users where id = p_user_id;
  select * into request from public.begin_subscription_refund(p_tenant_id);
  update public.subscription_refund_requests
    set requested_by = p_user_id, requester_name = owner_profile.name, requester_email = owner_email
    where tenant_id = p_tenant_id and requested_by is null
    returning * into request;
  if not found then select * into request from public.subscription_refund_requests where tenant_id = p_tenant_id; end if;
  return request;
end;
$$;
revoke all on function public.begin_manual_subscription_refund(uuid, uuid) from public, anon, authenticated;
grant execute on function public.begin_manual_subscription_refund(uuid, uuid) to service_role;

create or replace function public.list_manual_subscription_refunds()
returns table (
  tenant_id uuid, tenant_name text, requester_name text, requester_email text,
  provider_payment_id text, paid_at timestamptz, amount_cents integer,
  requested_at timestamptz, confirmed_at timestamptz, cancellation_confirmed_at timestamptz
) language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_superadmin() then raise exception 'Acesso restrito ao administrador da plataforma.'; end if;
  return query
    select r.tenant_id, t.name, r.requester_name, r.requester_email,
      r.provider_payment_id, p.paid_at, p.amount_cents,
      r.requested_at, r.confirmed_at, s.cancellation_confirmed_at
    from public.subscription_refund_requests r
    join public.tenants t on t.id = r.tenant_id
    join public.subscription_payments p on p.provider_invoice_id = r.provider_invoice_id
    join public.subscriptions s on s.tenant_id = r.tenant_id
    order by (r.confirmed_at is not null), r.requested_at desc;
end;
$$;
revoke all on function public.list_manual_subscription_refunds() from public, anon;
grant execute on function public.list_manual_subscription_refunds() to authenticated;
