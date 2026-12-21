'use client';

import { Badge, Button, Card, Empty, ErrorBanner, Field, formatPaise, Input, Loading, PageHeader, Select, Table, Td, useAction, useLoad } from '@xeva/ui';
import { useState } from 'react';
import { useTenant } from '../tenant';
import { rupees } from '../shared';

interface Member { id: string; fullName: string; role: string; phone: string | null; isActive: boolean; monthlySalaryPaise: number | null }
interface Shift { id: string; staffId: string; date: string; startTime: string; endTime: string; staff: { fullName: string; role: string } }
interface Attendance { status: string; checkInAt: string | null; checkOutAt: string | null }
interface Row extends Member { shifts: { startTime: string; endTime: string }[]; attendance: Attendance | null }

const TABS = ['Attendance', 'Shifts', 'Team'] as const;
const ROLES = ['Manager', 'Cashier', 'Captain', 'Waiter', 'Cook', 'Helper', 'Rider', 'Cleaner'];
const time = (iso: string | null) => (iso ? new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) : '–');
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/** Staff records with roles, the week's shifts and today's attendance register. */
export default function StaffScreen() {
  const { call, branchId } = useTenant();
  const action = useAction();
  const [tab, setTab] = useState<(typeof TABS)[number]>('Attendance');
  const from = isoDay(new Date());
  const to = isoDay(new Date(Date.now() + 6 * 864e5));
  const data = useLoad(async () => {
    const [members, register, shifts] = await Promise.all([
      call<Member[]>('/staff/members'),
      call<Row[]>('/staff/attendance'),
      call<Shift[]>(`/staff/shifts?from=${from}&to=${to}`),
    ]);
    return { members, register, shifts };
  }, [branchId]);
  const [m, setM] = useState({ fullName: '', role: 'Waiter', phone: '', salary: '' });
  const [s, setS] = useState({ staffId: '', date: from, startTime: '09:00', endTime: '17:00' });
  const run = async (fn: () => Promise<unknown>) => {
    await action.run(fn);
    data.reload();
  };
  const d = data.data;

  return (
    <>
      <PageHeader title="Staff" description="Staff records, roles, shifts and attendance." />
      <ErrorBanner error={data.error ?? action.error} />
      <div className="mb-4 flex flex-wrap gap-1">
        {TABS.map((t) => <Button key={t} variant={t === tab ? 'primary' : 'secondary'} onClick={() => setTab(t)}>{t}</Button>)}
      </div>
      {!d ? <Loading /> : tab === 'Attendance' ? (
        <Card title="Today">
          {d.register.length === 0 ? <Empty>Add your team first.</Empty> : (
            <Table head={['Name', 'Role', 'Shift', 'Status', 'In', 'Out', '']}>
              {d.register.map((r) => {
                const a = r.attendance;
                const post = (path: string, body?: unknown) => run(() => call(`/staff/attendance/${r.id}${path}`, { method: 'POST', body }));
                return (
                  <tr key={r.id}>
                    <Td className="font-medium text-stone-900">{r.fullName}</Td>
                    <Td>{r.role}</Td>
                    <Td>{r.shifts.map((x) => `${x.startTime}–${x.endTime}`).join(', ') || '–'}</Td>
                    <Td>{a ? <Badge tone={a.status === 'PRESENT' ? 'green' : 'amber'}>{a.status.replace('_', ' ')}</Badge> : '–'}</Td>
                    <Td>{time(a?.checkInAt ?? null)}</Td>
                    <Td>{time(a?.checkOutAt ?? null)}</Td>
                    <Td>
                      <span className="flex gap-1">
                          {!a?.checkInAt && <Button variant="secondary" disabled={action.busy} onClick={() => post('/check-in')}>Check in</Button>}
                          {a?.checkInAt && !a.checkOutAt && <Button variant="secondary" disabled={action.busy} onClick={() => post('/check-out')}>Check out</Button>}
                          {!a && <Button variant="ghost" disabled={action.busy} onClick={() => post('', { status: 'ABSENT' })}>Absent</Button>}
                          {!a && <Button variant="ghost" disabled={action.busy} onClick={() => post('', { status: 'LEAVE' })}>Leave</Button>}
                        </span>
                    </Td>
                  </tr>
                );
              })}
            </Table>
          )}
        </Card>
      ) : tab === 'Shifts' ? (
        <>
          <Card title="Add a shift" className="mb-4">
              <form className="grid gap-3 sm:grid-cols-[1fr_10rem_7rem_7rem_auto] sm:items-end" onSubmit={(e) => { e.preventDefault(); void run(() => call('/staff/shifts', { method: 'POST', body: s })); }}>
                <Field label="Staff">
                  <Select required value={s.staffId} onChange={(e) => setS({ ...s, staffId: e.target.value })}>
                    <option value="">Choose…</option>
                    {d.members.filter((x) => x.isActive).map((x) => <option key={x.id} value={x.id}>{x.fullName} ({x.role})</option>)}
                  </Select>
                </Field>
                <Field label="Date"><Input type="date" required value={s.date} onChange={(e) => setS({ ...s, date: e.target.value })} /></Field>
                <Field label="From"><Input type="time" required value={s.startTime} onChange={(e) => setS({ ...s, startTime: e.target.value })} /></Field>
                <Field label="To"><Input type="time" required value={s.endTime} onChange={(e) => setS({ ...s, endTime: e.target.value })} /></Field>
                <Button type="submit" disabled={action.busy}>Add</Button>
              </form>
            </Card>
          <Card title="Next 7 days">
            {d.shifts.length === 0 ? <Empty>No shifts planned.</Empty> : (
              <Table head={['Date', 'Name', 'Role', 'Time', '']}>
                {d.shifts.map((x) => (
                  <tr key={x.id}>
                    <Td>{new Date(x.date).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' })}</Td>
                    <Td className="font-medium text-stone-900">{x.staff.fullName}</Td>
                    <Td>{x.staff.role}</Td>
                    <Td>{x.startTime}–{x.endTime}</Td>
                    <Td><Button variant="ghost" disabled={action.busy} onClick={() => run(() => call(`/staff/shifts/${x.id}`, { method: 'DELETE' }))}>Remove</Button></Td>
                  </tr>
                ))}
              </Table>
            )}
          </Card>
        </>
      ) : (
        <>
          <Card title="Add a staff member" className="mb-4">
              <form className="grid gap-3 sm:grid-cols-[1fr_9rem_10rem_9rem_auto] sm:items-end" onSubmit={(e) => { e.preventDefault(); void run(async () => { await call('/staff/members', { method: 'POST', body: { fullName: m.fullName, role: m.role, phone: m.phone || undefined, monthlySalaryPaise: m.salary ? rupees(m.salary) : undefined } }); setM({ fullName: '', role: m.role, phone: '', salary: '' }); }); }}>
                <Field label="Name"><Input required value={m.fullName} onChange={(e) => setM({ ...m, fullName: e.target.value })} /></Field>
                <Field label="Role"><Select value={m.role} onChange={(e) => setM({ ...m, role: e.target.value })}>{ROLES.map((r) => <option key={r}>{r}</option>)}</Select></Field>
                <Field label="Phone"><Input inputMode="tel" value={m.phone} onChange={(e) => setM({ ...m, phone: e.target.value })} /></Field>
                <Field label="Salary / month ₹"><Input inputMode="decimal" value={m.salary} onChange={(e) => setM({ ...m, salary: e.target.value })} /></Field>
                <Button type="submit" disabled={action.busy}>Add</Button>
              </form>
            </Card>
          <Card title="Team">
            {d.members.length === 0 ? <Empty>No staff yet.</Empty> : (
              <Table head={['Name', 'Role', 'Phone', 'Salary', 'Status', '']}>
                {d.members.map((x) => (
                  <tr key={x.id}>
                    <Td className="font-medium text-stone-900">{x.fullName}</Td>
                    <Td>{x.role}</Td>
                    <Td>{x.phone ?? '–'}</Td>
                    <Td>{x.monthlySalaryPaise != null ? formatPaise(x.monthlySalaryPaise) : '–'}</Td>
                    <Td><Badge tone={x.isActive ? 'green' : 'gray'}>{x.isActive ? 'active' : 'left'}</Badge></Td>
                    <Td><Button variant="ghost" disabled={action.busy} onClick={() => run(() => call(`/staff/members/${x.id}`, { method: 'PATCH', body: { isActive: !x.isActive } }))}>{x.isActive ? 'Mark left' : 'Rehire'}</Button></Td>
                  </tr>
                ))}
              </Table>
            )}
          </Card>
        </>
      )}
    </>
  );
}
