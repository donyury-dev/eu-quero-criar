import { useEffect, useMemo, useState } from 'react';
import { MessageCircle } from 'lucide-react';
import type { Appointment, Tenant } from '../lib/types';
import { fmtDateBR, fmtTime } from '../lib/utils';
import { waLink } from './AgendaTab';

type Customer = { id: string; name: string; phone: string | null };
type Template = 'convite' | 'corte' | 'link' | 'lembrete' | 'confirmacao';

const TEMPLATES: { id: Template; label: string; needsAppointment?: boolean }[] = [
  { id: 'convite', label: 'Convidar para voltar' },
  { id: 'corte', label: 'Hora de cortar o cabelo' },
  { id: 'link', label: 'Enviar link da agenda' },
  { id: 'lembrete', label: 'Lembrar agendamento', needsAppointment: true },
  { id: 'confirmacao', label: 'Confirmar presença', needsAppointment: true },
];

function messageFor(template: Template, customer: Customer, tenant: Tenant, appointment: Appointment | undefined): string {
  const name = customer.name.trim().split(/\s+/)[0];
  const bookingUrl = `${window.location.origin}/#/agendar/${tenant.slug}`;
  if (template === 'corte') return `Olá, ${name}! Que tal renovar o corte? A ${tenant.name} está esperando por você. Escolha seu horário: ${bookingUrl}`;
  if (template === 'link') return `Olá, ${name}! Agende seu atendimento na ${tenant.name} pelo nosso link: ${bookingUrl}`;
  if (template === 'lembrete' && appointment) return `Olá, ${name}! Lembrete da ${tenant.name}: seu atendimento está agendado para ${fmtDateBR(appointment.appointment_date)} às ${fmtTime(appointment.start_time)}. Até lá!`;
  if (template === 'confirmacao' && appointment) return `Olá, ${name}! Você pode confirmar sua presença na ${tenant.name} no dia ${fmtDateBR(appointment.appointment_date)} às ${fmtTime(appointment.start_time)}? Se precisar remarcar, avise a gente.`;
  return `Olá, ${name}! Sentimos sua falta na ${tenant.name}. Que tal agendar seu próximo atendimento? Escolha um horário: ${bookingUrl}`;
}

export default function CustomerWhatsApp({ tenant, customers, appointments, initialCustomerId, loading }: {
  tenant: Tenant;
  customers: Customer[];
  appointments: Appointment[];
  initialCustomerId: string;
  loading: boolean;
}) {
  const [search, setSearch] = useState('');
  const [customerId, setCustomerId] = useState(initialCustomerId);
  const [phone, setPhone] = useState('');
  const [appointmentId, setAppointmentId] = useState('');
  const [template, setTemplate] = useState<Template>('convite');
  const [message, setMessage] = useState('');
  const customer = customers.find((item) => item.id === customerId);
  const filteredCustomers = useMemo(() => {
    const term = search.trim().toLocaleLowerCase('pt-BR');
    return customers.filter((item) => item.name.toLocaleLowerCase('pt-BR').includes(term) || (item.phone ?? '').includes(term) || item.id === customerId)
      .sort((first, second) => first.name.localeCompare(second.name, 'pt-BR'));
  }, [customers, search, customerId]);
  const upcoming = useMemo(() => {
    if (!customer) return [];
    const customerPhone = customer.phone?.replace(/\D/g, '');
    return appointments.filter((item) => {
      const sameCustomer = item.customer_id === customer.id || (!item.customer_id && !!customerPhone && item.customer_phone?.replace(/\D/g, '') === customerPhone);
      return sameCustomer && item.status === 'confirmed' && new Date(`${item.appointment_date}T${item.start_time}`).getTime() >= Date.now();
    }).sort((first, second) => `${first.appointment_date}T${first.start_time}`.localeCompare(`${second.appointment_date}T${second.start_time}`));
  }, [appointments, customer]);
  const appointment = upcoming.find((item) => item.id === appointmentId);
  const digits = phone.replace(/\D/g, '');
  const validPhone = digits.length === 10 || digits.length === 11 || ((digits.length === 12 || digits.length === 13) && digits.startsWith('55'));

  useEffect(() => {
    setPhone(customer?.phone ?? '');
    setAppointmentId('');
    setTemplate('convite');
  }, [customerId, customer?.phone]);

  useEffect(() => {
    if (!customer) {
      setMessage('');
      return;
    }
    setMessage(messageFor(template, customer, tenant, appointment));
  }, [customer, tenant, template, appointment]);

  const needsAppointment = TEMPLATES.find((item) => item.id === template)?.needsAppointment;

  return (
    <div className="max-w-2xl space-y-4">
      <div>
        <h2 className="font-bold flex items-center gap-2"><MessageCircle size={18} className="text-emerald-600" /> Mensagens pelo WhatsApp</h2>
        <p className="text-xs text-slate-500 mt-1">Escolha um cliente e uma mensagem. Você pode editar o texto antes de enviar pelo seu WhatsApp.</p>
      </div>
      <div className="card p-4 space-y-4">
        <label className="block">
          <span className="text-xs font-semibold text-slate-600 block mb-1">Pesquisar cliente</span>
          <input className="input" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Nome ou telefone" />
        </label>
        <label className="block">
          <span className="text-xs font-semibold text-slate-600 block mb-1">Cliente</span>
          <select className="input" value={customerId} onChange={(event) => setCustomerId(event.target.value)} disabled={loading}>
            <option value="">{loading ? 'Carregando clientes…' : 'Selecione um cliente'}</option>
            {filteredCustomers.map((item) => <option key={item.id} value={item.id}>{item.name}{item.phone ? ` — ${item.phone}` : ' — sem telefone'}</option>)}
          </select>
        </label>
        {customer && (
          <>
            <label className="block">
              <span className="text-xs font-semibold text-slate-600 block mb-1">WhatsApp do cliente, com DDD</span>
              <input className="input" type="tel" value={phone} onChange={(event) => setPhone(event.target.value)} placeholder="Ex.: 11999999999" />
              {!validPhone && <span className="text-xs text-amber-700 block mt-1">Informe um número brasileiro válido com DDD. Alterações aqui não mudam o cadastro.</span>}
            </label>
            <div>
              <span className="text-xs font-semibold text-slate-600 block mb-2">Mensagem pronta</span>
              <div className="flex flex-wrap gap-2">
                {TEMPLATES.map((item) => (
                  <button key={item.id} type="button" onClick={() => setTemplate(item.id)} className={`text-xs font-semibold px-3 py-2 rounded-full border ${template === item.id ? 'bg-emerald-50 border-emerald-500 text-emerald-800' : 'border-slate-200 text-slate-600 hover:border-slate-400'}`}>
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
            {needsAppointment && (
              <label className="block">
                <span className="text-xs font-semibold text-slate-600 block mb-1">Agendamento confirmado</span>
                <select className="input" value={appointmentId} onChange={(event) => setAppointmentId(event.target.value)}>
                  <option value="">Selecione o agendamento</option>
                  {upcoming.map((item) => <option key={item.id} value={item.id}>{fmtDateBR(item.appointment_date)} às {fmtTime(item.start_time)}</option>)}
                </select>
                {upcoming.length === 0 && <span className="text-xs text-amber-700 block mt-1">Nenhum agendamento futuro confirmado para este cliente.</span>}
              </label>
            )}
            {(!needsAppointment || appointment) && (
              <label className="block">
                <span className="text-xs font-semibold text-slate-600 block mb-1">Mensagem para {customer.name}</span>
                <textarea className="input min-h-32 text-sm" value={message} onChange={(event) => setMessage(event.target.value)} rows={5} />
              </label>
            )}
            {validPhone && message.trim() && (!needsAppointment || appointment) ? (
              <a href={waLink(phone, message)} target="_blank" rel="noopener noreferrer" className="w-full py-3 rounded-xl font-semibold text-sm text-white flex items-center justify-center gap-2 bg-[#25D366] hover:bg-[#1fb959]">
                <MessageCircle size={16} /> Abrir WhatsApp
              </a>
            ) : (
              <button type="button" disabled className="w-full py-3 rounded-xl font-semibold text-sm text-white bg-slate-300">Abrir WhatsApp</button>
            )}
            <p className="text-xs text-slate-500 text-center">A mensagem não é enviada automaticamente. Confira o destinatário e confirme o envio no WhatsApp.</p>
          </>
        )}
      </div>
    </div>
  );
}
